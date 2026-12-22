'use strict';
/**
 * live-captions.js — target-language rendering for the live captions feed
 * (GET /api/chat-ai/live-captions/:username?to=<lang>).
 *
 * The speech timeline stores each line's original words (`text`, `lang`) and, for non-English channels, the
 * English rendering (`text_en`). This turns a page of rows into a viewer's chosen language through Live's cached
 * i18n batch (translateMany): same-language lines and stored English reuse the row, every other line is translated
 * once and cached globally by (from, to, text). A failed/unavailable translation leaves `text_to: null`, never
 * invented text; callers fall back to the original line. A translation that lands after its poll's deadline is
 * resent on a later poll as `revised` (lateTranslations).
 */
function supportedLanguages(i18n) {
    const names = i18n && i18n.LANG_NAMES && typeof i18n.LANG_NAMES === 'object' ? i18n.LANG_NAMES : {};
    return Object.keys(names).map((code) => ({
        code, name: typeof i18n.langName === 'function' ? i18n.langName(code) : code,
        flag: typeof i18n.langFlag === 'function' ? i18n.langFlag(code) : '',
    }));
}

/** Normalize ?to=: undefined → no target (legacy English rendering); a supported language code or an error. */
function normalizeTarget(raw, i18n) {
    if (raw === undefined) return { target: null };
    if (typeof raw !== 'string') return { error: 'Unsupported caption language' };
    const code = raw.trim().toLowerCase();
    if (!code || code === 'auto' || !i18n || typeof i18n.isAllowedLang !== 'function' || !i18n.isAllowedLang(code)) {
        return { error: 'Unsupported caption language' };
    }
    return { target: code };
}

// How long one caption poll waits for the model before answering with `text_to: null`. The panel polls every 6 s, so
// the default leaves a normal model call (a few seconds) room to land on the line's first poll, and stays under the
// poll interval. LIVE_CAPTION_DEADLINE_MS overrides it (read per call, clamped to 50 ms … 10 s). A line answered
// late is not lost: the job keeps filling the cache, and lateTranslations() resends it on the next poll.
const DEFAULT_DEADLINE_MS = 4000;
function deadlineMs() {
    const v = Number(process.env.LIVE_CAPTION_DEADLINE_MS);
    return Math.max(50, Math.min(10_000, Number.isFinite(v) && v > 0 ? v : DEFAULT_DEADLINE_MS));
}
// How many rows at or before ?after= are re-read for late translations.
const REVISE_WINDOW = 10;

function _lineLang(l) {
    return typeof l.lang === 'string' && l.lang.trim() ? l.lang.trim().toLowerCase() : 'en';
}

/** Copies of the lines with `text_to` set where no model is needed, and the indexes that still need one. */
function _plan(lines, to) {
    const out = (Array.isArray(lines) ? lines : []).map((l) => ({ ...l }));
    const pending = [];
    for (let i = 0; i < out.length; i++) {
        const l = out[i];
        if (!l || typeof l.text !== 'string') continue;
        if (_lineLang(l) === to) { l.text_to = l.text; continue; }
        if (to === 'en' && typeof l.text_en === 'string' && l.text_en.trim()) { l.text_to = l.text_en; continue; }
        pending.push(i);
    }
    return { out, pending };
}

function _pick(l, t, to) {
    if (t && t.same === true) return l.text;
    if (t && typeof t.text === 'string' && t.text.trim()) return t.text;
    if (to === 'en' && typeof l.text_en === 'string' && l.text_en.trim()) return l.text_en;
    return null;
}

async function localizeLines(lines, to, { i18n, deadlineMs: limitMs = deadlineMs() } = {}) {
    const list = Array.isArray(lines) ? lines : [];
    if (!to) return list;
    const { out, pending } = _plan(list, to);
    if (!pending.length) return out;
    let translated = null;
    if (i18n && typeof i18n.translateMany === 'function') {
        // perLineFallback off: on a deadline, a drifted answer must not turn into one serial model call per line.
        const work = Promise.resolve().then(() => i18n.translateMany(pending.map((i) => out[i].text), {
            to, context: 'speech', froms: pending.map((i) => _lineLang(out[i])), perLineFallback: false,
        })).catch(() => null);
        const limit = Number(limitMs);
        if (Number.isFinite(limit) && limit > 0) {
            let timer = null;
            const timeout = new Promise((resolve) => {
                timer = setTimeout(() => resolve(null), limit);
                if (timer && timer.unref) timer.unref();
            });
            translated = await Promise.race([work, timeout]);
            if (timer) clearTimeout(timer);
        } else {
            translated = await work;
        }
    }
    for (let k = 0; k < pending.length; k++) {
        const l = out[pending[k]];
        l.text_to = _pick(l, translated && translated[k], to);
    }
    return out;
}

/**
 * Lines already sent (ids at or before ?after=) whose target-language text needed the model and is now in the
 * cache: [{ id, text_to }]. The client polls ?after=<last id>, so a line whose translation missed its first poll's
 * deadline would otherwise never be sent again. Cache only: this never starts a model call.
 */
async function lateTranslations(lines, to, { i18n } = {}) {
    if (!to || !i18n || typeof i18n.translateMany !== 'function') return [];
    const { out, pending } = _plan(lines, to);
    if (!pending.length) return [];
    let found = null;
    try {
        found = await i18n.translateMany(pending.map((i) => out[i].text), {
            to, context: 'speech', froms: pending.map((i) => _lineLang(out[i])), cacheOnly: true,
        });
    } catch { found = null; }
    const revised = [];
    for (let k = 0; k < pending.length; k++) {
        const l = out[pending[k]];
        const t = found && found[k];
        if (!t) continue;
        const text = _pick(l, t, to);
        if (text) revised.push({ id: l.id, text_to: text });
    }
    return revised;
}

module.exports = { supportedLanguages, normalizeTarget, localizeLines, lateTranslations, deadlineMs, DEFAULT_DEADLINE_MS, REVISE_WINDOW };
