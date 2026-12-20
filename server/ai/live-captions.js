'use strict';
/**
 * live-captions.js — target-language rendering for the live captions feed
 * (GET /api/chat-ai/live-captions/:username?to=<lang>).
 *
 * The speech timeline stores each line's original words (`text`, `lang`) and, for non-English channels, the
 * English rendering (`text_en`). This turns a page of rows into a viewer's chosen language through Live's cached
 * i18n batch (translateMany): same-language lines and stored English reuse the row, every other line is translated
 * once and cached globally by (from, to, text). A failed/unavailable translation leaves `text_to: null`, never
 * invented text; callers fall back to the original line.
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

const DEFAULT_DEADLINE_MS = Math.max(50, Math.min(10_000, Number(process.env.LIVE_CAPTION_DEADLINE_MS) || 1000));

async function localizeLines(lines, to, { i18n, deadlineMs = DEFAULT_DEADLINE_MS } = {}) {
    const list = Array.isArray(lines) ? lines : [];
    if (!to) return list;
    const out = list.map((l) => ({ ...l }));
    const pending = [];
    const pendingLangs = [];
    for (let i = 0; i < out.length; i++) {
        const l = out[i];
        if (!l || typeof l.text !== 'string') continue;
        const lang = typeof l.lang === 'string' && l.lang.trim() ? l.lang.trim().toLowerCase() : 'en';
        if (lang === to) { l.text_to = l.text; continue; }
        if (to === 'en' && typeof l.text_en === 'string' && l.text_en.trim()) { l.text_to = l.text_en; continue; }
        pending.push(i);
        pendingLangs.push(lang);
    }
    if (!pending.length) return out;
    let translated = null;
    if (i18n && typeof i18n.translateMany === 'function') {
        const work = Promise.resolve().then(() => i18n.translateMany(pending.map((i) => out[i].text), {
            to, context: 'speech', froms: pendingLangs,
        })).catch(() => null);
        const limit = Number(deadlineMs);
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
        const t = translated && translated[k];
        if (t && t.same === true) l.text_to = l.text;
        else if (t && typeof t.text === 'string' && t.text.trim()) l.text_to = t.text;
        else if (to === 'en' && typeof l.text_en === 'string' && l.text_en.trim()) l.text_to = l.text_en;
        else l.text_to = null;
    }
    return out;
}

module.exports = { supportedLanguages, normalizeTarget, localizeLines, DEFAULT_DEADLINE_MS };
