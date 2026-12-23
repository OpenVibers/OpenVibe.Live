/**
 * i18n/translate.js — language detection + LLM translation for chat, bios and live speech.
 *
 * Built for streamers who don't stream in English (JapaneseOldGuy was the first): the
 * owner couldn't read him, and his bio asks viewers not to type English. This module is
 * the ONE place that answers three questions:
 *
 *   detectLang(text)        → 'ja' | 'ko' | 'zh' | 'ru' | … | 'en' (latin script) | null
 *   channelLanguage(userId) → the language a channel lives in: the streamer's explicit
 *                             channels.chat_language, else detected from their bio/name.
 *   translate(text, {from, to}) → cached LLM translation (memory LRU + `translations` table)
 *
 * On top of those, translateChatMessage() picks the DIRECTION for a chat line:
 *   - a non-English message  → English   (so the owner + English viewers can read it)
 *   - an English message in a non-English channel → the channel's language
 *     (so the streamer can read his own chat without anyone typing Japanese)
 *
 * Every translation is a run of OpenVibe.AI's live.translate workflow (ai/ai-service.js), gated on
 * ai/llm.js's master switch; when AI is off it all silently returns null and the site behaves
 * exactly as before.
 */
'use strict';
const crypto = require('crypto');
const db = require('../db/database');
let llm = null;
try { llm = require('../ai/llm'); } catch { llm = null; }
let aiService = null;
try { aiService = require('../ai/ai-service'); } catch { aiService = null; }

const LANG_NAMES = {
    en: 'English', ja: 'Japanese', ko: 'Korean', zh: 'Chinese', ru: 'Russian', uk: 'Ukrainian', ar: 'Arabic',
    th: 'Thai', he: 'Hebrew', el: 'Greek', hi: 'Hindi', es: 'Spanish', pt: 'Portuguese', fr: 'French',
    de: 'German', it: 'Italian', tr: 'Turkish', vi: 'Vietnamese', id: 'Indonesian', pl: 'Polish', nl: 'Dutch',
};
const LANG_FLAGS = { en: '🇺🇸', ja: '🇯🇵', ko: '🇰🇷', zh: '🇨🇳', ru: '🇷🇺', uk: '🇺🇦', ar: '🇸🇦', th: '🇹🇭', he: '🇮🇱', el: '🇬🇷', hi: '🇮🇳', es: '🇪🇸', pt: '🇧🇷', fr: '🇫🇷', de: '🇩🇪', it: '🇮🇹', tr: '🇹🇷', vi: '🇻🇳', id: '🇮🇩', pl: '🇵🇱', nl: '🇳🇱' };
const ALLOWED = new Set(['auto', ...Object.keys(LANG_NAMES)]);

function langName(code) { return LANG_NAMES[code] || code || 'English'; }
function langFlag(code) { return LANG_FLAGS[code] || '🌐'; }
function isAllowedLang(code) { return ALLOWED.has(String(code || '')); }

// ── Detection (no model call) ──────────────────────────────────────────────────────
// public/js/lang-detect.js, the same file chat uses in the browser: scripts decide non-Latin text, common words and
// letters decide Latin-script languages (Spanish, French, German, …). Latin text it cannot place (slang, names, one
// word) is reported as 'en', as before, so direction-picking stays "Latin vs the channel's script" for it.
const OVLang = require('../../public/js/lang-detect');
function detectLang(text) {
    const d = OVLang.detect(text);
    if (d.lang && d.confidence >= 0.6) return d.lang;
    if (/[A-Za-z\u00c0-\u024f]/.test(String(text || ''))) return 'en';
    return d.lang || null;
}

/**
 * The first non-English language found in any LINE of a longer text. A bio like
 * "I don't speak English … おっさんの垂れ流し配信" is mostly Latin letters overall, so whole-text
 * detection says 'en'; per line, the Japanese line wins — which is the right answer for
 * "what language does this streamer live in".
 */
// A channel's language is inferred only from non-Latin scripts: one French line in an English bio must not make every
// English chat line a model call. A Latin-script channel language is the streamer's explicit chat_language setting.
const SCRIPT_LANGS = new Set(['ja', 'ko', 'zh', 'ru', 'uk', 'ar', 'th', 'he', 'el', 'hi']);
function detectForeignInText(text) {
    const lines = String(text || '').split(/[\n\r]+|(?<=[。！？.!?])\s+/);
    for (const line of lines) {
        const l = detectLang(line);
        if (l && SCRIPT_LANGS.has(l)) return l;
    }
    return null;
}

/** Is there anything worth translating (letters, not just emotes/links/numbers)? */
function translatable(text) {
    const s = String(text || '').trim();
    if (s.length < 2 || s.length > 1200) return false;
    const stripped = s
        .replace(/https?:\/\/\S+/gi, '')
        .replace(/:[a-z0-9_]+:/gi, '')          // :emote:
        .replace(/[!/]\w+/g, '')                 // !commands  /commands
        .replace(/@\w+/g, '');
    return /\p{L}{2,}/u.test(stripped);
}

// ── Channel language ─────────────────────────────────────────────────────────────
const _chanCache = new Map(); // userId → { lang, at }
async function channelLanguage(userId) {
    const id = parseInt(userId, 10);
    if (!id) return 'en';
    const hit = _chanCache.get(id);
    if (hit && Date.now() - hit.at < 5 * 60_000) return hit.lang;
    let lang = 'en';
    try {
        const ch = await db.getChannelByUserId(id);
        const explicit = String(ch?.chat_language || 'auto').toLowerCase();
        if (explicit !== 'auto' && ALLOWED.has(explicit)) lang = explicit;
        else {
            const u = await db.getUserById(id);
            // Bio wins (it is where "I don't speak English" lives); a name/title only if it is
            // clearly in another script.
            const bioLang = detectForeignInText(u?.bio || '');
            const nameLang = detectLang(`${u?.display_name || ''} ${ch?.title || ''}`);
            lang = bioLang || ((nameLang && SCRIPT_LANGS.has(nameLang)) ? nameLang : 'en');
        }
    } catch { lang = 'en'; }
    _chanCache.set(id, { lang, at: Date.now() });
    return lang;
}
function invalidateChannel(userId) { _chanCache.delete(parseInt(userId, 10)); }
/** { code, name, flag, explicit } for API responses. */
async function channelMeta(userId) {
    const code = await channelLanguage(userId);
    let explicit = false;
    try { const ch = await db.getChannelByUserId(parseInt(userId, 10)); explicit = !!(ch && ch.chat_language && ch.chat_language !== 'auto'); } catch { /* */ }
    return { code, name: langName(code), flag: langFlag(code), explicit, translate: await available() };
}

// ── Translation (LLM, cached) ────────────────────────────────────────────────────
async function siteEnabled() {
    try {
        const v = await db.getSetting('chat_translate_enabled');
        if (v === undefined || v === null || v === '') return true;   // default ON
        return !(String(v) === 'false' || String(v) === '0');
    } catch { return true; }
}
async function available() { return !!(llm && aiService && llm.isEnabled && await llm.isEnabled() && await siteEnabled()); }

const _mem = new Map();   // key → text (LRU-ish, capped)
const MEM_MAX = 1500;
function _memGet(k) { const v = _mem.get(k); if (v !== undefined) { _mem.delete(k); _mem.set(k, v); } return v; }
function _memSet(k, v) { _mem.set(k, v); if (_mem.size > MEM_MAX) _mem.delete(_mem.keys().next().value); }
function cacheKey(text, from, to) { return crypto.createHash('sha1').update(`${from}|${to}|${String(text).trim()}`).digest('hex'); }
/** A cached translation: the text, '' when the model said it needs none, undefined when not cached. */
async function cached(text, from, to) {
    const key = cacheKey(text, from, to);
    const hit = _memGet(key);
    if (hit !== undefined) return hit;
    try {
        const row = await db.get('SELECT text FROM translations WHERE key = ?', [key]);
        if (row && row.text) { _memSet(key, row.text); return row.text; }
    } catch { /* no table yet */ }
    return undefined;
}
async function remember(text, from, to, out) {
    const key = cacheKey(text, from, to);
    _memSet(key, out || '');
    if (out) { try { await db.run('INSERT INTO translations (key, src, dst, text) VALUES (?, ?, ?, ?) ON CONFLICT (key) DO UPDATE SET src = excluded.src, dst = excluded.dst, text = excluded.text', [key, from, to, out]); } catch { /* */ } }
}

let _inflight = 0;
const MAX_INFLIGHT = 3;
const _queue = [];
const MAX_QUEUE = 60;
function _slot() {
    if (_inflight < MAX_INFLIGHT) { _inflight++; return Promise.resolve(true); }
    if (_queue.length >= MAX_QUEUE) return Promise.resolve(false);   // shed load: the line simply stays untranslated
    return new Promise((resolve) => _queue.push(resolve));
}
function _release() {
    const next = _queue.shift();
    if (next) next(true); else _inflight = Math.max(0, _inflight - 1);
}

/**
 * Translate `text` from → to. Returns the translated string or null (AI off, over budget,
 * nothing to translate, provider failure). `context` lets the prompt know the kind of
 * text ('chat' | 'bio' | 'speech') so tone is preserved appropriately.
 */
async function translate(text, { from = 'auto', to = 'en', context = 'chat', maxTokens } = {}) {
    if (!translatable(text)) return null;
    if (from === to) return null;
    const hit = await cached(text, from, to);
    if (hit !== undefined) return hit || null;
    if (!await available()) return null;
    const ok = await _slot();
    if (!ok) return null;
    try {
        // The prompt lives in OpenVibe.AI (workflow live.translate).
        const o = await aiService.structured('live.translate', { text: String(text).trim(), from, to, context, max_tokens: maxTokens || undefined });
        if (o && o.unchanged) { await remember(text, from, to, ''); return null; }
        const out = o && typeof o.text === 'string' ? o.text.trim() : '';
        if (!out) return null;
        await remember(text, from, to, out);
        return out;
    } catch { return null; }
    finally { _release(); }
}

/**
 * Pick the direction for a chat line in a channel and translate it.
 * @returns {Promise<{from:string,to:string,text:string}|null>}
 */
async function translateChatMessage(message, channelUserId) {
    if (!await available() || !translatable(message)) return null;
    const from = detectLang(message);
    if (!from) return null;
    // Translating foreign text for everyone spends a model call on every such line, so only when detection is sure
    // (a lone 草 or a two-word line stays as it is; each viewer's translate button covers those).
    if (from !== 'en' && OVLang.detect(message).confidence < 0.85) return null;
    const chan = await channelLanguage(channelUserId);
    let to = null;
    if (from !== 'en') to = 'en';                 // foreign → English, always
    else if (chan !== 'en') to = chan;            // English in a Japanese channel → Japanese
    if (!to || to === from) return null;
    const text = await translate(message, { from, to, context: 'chat' });
    return text ? { from, to, text } : null;
}

// Cold batches: overlapping callers of the same work share one model job. A job that produced nothing (model down,
// refused, shed) pauses model calls for that target language and context briefly: keyed by (to, context), not by the
// batch's lines, so a down model is not called again on every poll just because a new line joined the batch. The
// deadline for a live-caption render is enforced by the caller (server/ai/live-captions.js), while the job still
// fills the per-line cache for the next poll. Both maps are bounded.
const BATCH_RETRY_MS = 5000;
const _batchInflight = new Map();
const _batchFailedAt = new Map();
function _batchKey(to, context, perLineFallback, entries) {
    const lines = entries.map((n) => `${n.from}\u0000${n.t}`).sort();
    return crypto.createHash('sha1').update(JSON.stringify([to, context, !!perLineFallback, lines])).digest('hex');
}
function _cooldownKey(to, context) { return `${to}\u0000${context}`; }
function _noteBatchFailure(key, failed) {
    if (failed) {
        _batchFailedAt.delete(key);
        _batchFailedAt.set(key, Date.now());
        if (_batchFailedAt.size > 500) _batchFailedAt.delete(_batchFailedAt.keys().next().value);
    } else {
        _batchFailedAt.delete(key);
    }
}

/**
 * Translate an array of speech lines (one LLM call), returning an array aligned to the
 * input (null where a line could not be translated). When the answer's line count drifts, the
 * first 8 lines are retried one call each (the recorder's English text for non-English speech,
 * server/ai/timeline-job.js, is saved once and never redone); `perLineFallback: false` skips that
 * retry for a caller on a deadline (live captions), whose lines then stay untranslated.
 */
const PER_LINE_FALLBACK_MAX = 8;
async function translateLines(lines, { from, to = 'en', context = 'speech', perLineFallback = true } = {}) {
    const src = (lines || []).map(l => String(l || '').trim());
    const out = new Array(src.length).fill(null);
    const idx = src.map((l, i) => translatable(l) ? i : -1).filter(i => i >= 0);
    if (!idx.length || !await available()) return out;
    const joined = idx.map(i => src[i].replace(/\s*\n\s*/g, ' ')).join('\n');
    const t = await translate(joined, { from, to, context, maxTokens: 1200 });
    if (!t) return out;
    const parts = t.split('\n').map(x => x.trim()).filter(Boolean);
    if (parts.length === idx.length) { idx.forEach((i, k) => { out[i] = parts[k]; }); return out; }
    if (!perLineFallback) return out;
    // Line count drifted — fall back to one call per line (bounded).
    for (const i of idx.slice(0, PER_LINE_FALLBACK_MAX)) out[i] = await translate(src[i], { from, to, context });
    return out;
}

/**
 * Many chat lines to one language, for a viewer (the batch endpoint behind auto-translate). Each line is checked
 * before any model call: nothing to translate → null; already in `to` → { same: true }; cached → the cached text.
 * `froms` may supply known source languages per line (stored speech rows), so a short line the detector cannot
 * place still reaches translation. What is left goes to the model in grouped calls (translateLines, with its capped
 * per-line retry unless `perLineFallback: false`), overlapping callers of the same work share one job, a job that
 * produced nothing pauses that target and context for a few seconds, and each line is cached on its own.
 * `cacheOnly: true` answers from the cache and never calls the model.
 * @returns {Promise<Array<{from:string,text:string}|{same:true,from:string}|null>>} aligned to `texts`
 */
async function translateMany(texts, { to = 'en', context = 'chat', froms = null, perLineFallback = true, cacheOnly = false } = {}) {
    const list = Array.isArray(texts) ? texts : [];
    const out = list.map(() => null);
    const need = [];
    for (let i = 0; i < list.length; i++) {
        const raw = list[i];
        if (!translatable(raw)) continue;
        const t = String(raw || '').trim();
        let from = null;
        if (Array.isArray(froms) && typeof froms[i] === 'string') {
            const known = froms[i].trim().toLowerCase();
            if (known && known !== 'auto' && ALLOWED.has(known)) from = known;
        }
        if (!from) {
            const d = OVLang.detect(t);
            if (!d.lang) continue;   // slang, emote names, one short word: no language to translate from, no call
            from = d.confidence >= 0.6 ? d.lang : 'auto';
        }
        if (from === to) { out[i] = { same: true, from }; continue; }
        const hit = await cached(t, from, to);
        if (hit !== undefined) { out[i] = hit ? { from, text: hit } : { same: true, from }; continue; }
        need.push({ i, t, from });
    }
    if (cacheOnly || !need.length || !await available()) return out;
    const cooldown = _cooldownKey(to, context);
    const failedAt = _batchFailedAt.get(cooldown);
    if (failedAt && Date.now() - failedAt < BATCH_RETRY_MS) return out;
    const key = _batchKey(to, context, perLineFallback, need);
    let job = _batchInflight.get(key);
    if (!job) {
        // A batch the model answered, even with "nothing to translate", is not a failure: only one that got no
        // answer at all (model down, refused, shed) pauses the language.
        let answered = false;
        const run = async () => {
            const results = new Map();
            // One model call per group whose joined text stays under the translate() input cap (1200 chars).
            const groups = [];
            let cur = [], len = 0;
            for (const n of need) {
                const l = n.t.length + 1;
                if (cur.length && len + l > 1000) { groups.push(cur); cur = []; len = 0; }
                cur.push(n); len += l;
            }
            if (cur.length) groups.push(cur);
            for (const g of groups) {
                const distinctFrom = new Set(g.map((n) => n.from));
                const from = distinctFrom.size === 1 ? [...distinctFrom][0] : 'auto';
                let lines = [];
                try { lines = await translateLines(g.map((n) => n.t), { from, to, context, perLineFallback }); } catch { lines = []; }
                for (const [k, n] of g.entries()) {
                    if (!lines[k]) {
                        // The model's "nothing to translate" (cached as '') is an answer: { same: true }, no cooldown.
                        if (await cached(n.t, n.from, to) === '') { answered = true; results.set(`${n.from}\u0000${n.t}`, { from: n.from, same: true }); }
                        continue;
                    }
                    await remember(n.t, n.from, to, lines[k]);
                    results.set(`${n.from}\u0000${n.t}`, { from: n.from, text: lines[k] });
                }
                if (!answered && await cached(g.map((n) => n.t.replace(/\s*\n\s*/g, ' ')).join('\n'), from, to) === '') answered = true;
            }
            return results;
        };
        job = run().then((results) => {
            _noteBatchFailure(cooldown, results.size === 0 && !answered);
            return results;
        }).catch(() => {
            _noteBatchFailure(cooldown, true);
            return new Map();
        }).finally(() => {
            if (_batchInflight.get(key) === job) _batchInflight.delete(key);
        });
        _batchInflight.set(key, job);
    }
    const results = await job;
    for (const n of need) {
        const got = results.get(`${n.from}\u0000${n.t}`);
        if (got) out[n.i] = got.same ? { same: true, from: n.from } : { from: n.from, text: got.text };
    }
    return out;
}

module.exports = {
    detectLang, detectForeignInText, translatable, channelLanguage, channelMeta, invalidateChannel, translate, translateChatMessage, translateLines, translateMany,
    langName, langFlag, isAllowedLang, available, siteEnabled, LANG_NAMES, LANG_FLAGS,
};
