'use strict';

// An audience must be JUST the noun phrase that completes "Live streaming for ___" — strip any
// baked-in "(live) streaming for" / "for" prefix (some LLM outputs include it → "Live streaming
// for live streaming for nomads") and trailing punctuation.
function _cleanAudience(raw) {
    return String(raw == null ? '' : raw)
        .replace(/^\s*(live\s+)?streaming\s+for\s+/i, '')
        .replace(/^\s*for\s+/i, '')
        .replace(/^["'‘’“”\-\s]+|["'‘’“”\s]+$/g, '')
        .replace(/[.!,;:]+$/, '')
        .trim();
}

// What the hero may say: server/ai/hero-copy.js (no "free", nothing about looks, nothing crude, no keyboard-mash names).
const { publicOk } = require('../ai/hero-copy');

const LEGACY_KEY = 'home_hero_slogans';
const VERSIONED_KEY = 'home_hero_slogans_v2';

function asRecord(raw) {
    const obj = typeof raw === 'string' ? JSON.parse(raw) : raw;
    return obj && typeof obj === 'object' && !Array.isArray(obj) ? obj : null;
}

// Keep the old key readable until a v2 writer claims the copy. An old release can keep
// writing its own key during deployment but cannot overwrite a v2 tombstone. Don't use
// reset until all *readers* are upgraded too: an old reader still sees the old key.
function createSloganStore(db) {
    async function read() {
        const row = await db.get(
            `SELECT (SELECT value FROM app_state WHERE key = ?) AS versioned,
                    (SELECT value FROM app_state WHERE key = ?) AS legacy`, [VERSIONED_KEY, LEGACY_KEY]);
        if (!row) throw new Error('hero slogan state unavailable');
        const { versioned, legacy } = row;
        let record = { state: 'cold', revision: null };
        try {
            if (versioned != null) {
                const candidate = asRecord(versioned);
                if (!Number.isSafeInteger(candidate?.revision) || candidate.revision < 1 || !['ready', 'reset'].includes(candidate.state)) {
                    throw new Error('unknown versioned hero slogan state');
                }
                record = candidate;
            } else if (legacy != null && legacy !== '') {
                const candidate = asRecord(legacy);
                if (!candidate) throw new Error('unknown legacy hero slogan state');
                record = { ...candidate, state: 'ready', revision: null };
            }
        } catch { record = { state: 'unavailable', revision: null }; }
        return { versioned, record };
    }

    async function replace(expected, state, data = {}) {
        // Never roll the revision backward if the versioned row is corrupt or exhausted.
        const previous = expected.record.revision;
        if (expected.versioned != null && (!Number.isSafeInteger(previous) || previous < 1 || previous >= Number.MAX_SAFE_INTEGER)) {
            throw new Error('hero slogan revision is unavailable');
        }
        const revision = (previous || 0) + 1;
        const next = JSON.stringify({ ...data, state, revision });
        const result = expected.versioned == null
            ? await db.run(`INSERT INTO app_state (key, value) VALUES (?, ?) ON CONFLICT (key) DO NOTHING`, [VERSIONED_KEY, next])
            : await db.run(`UPDATE app_state SET value = ?, updated_at = ov_now() WHERE key = ? AND value = ?`, [next, VERSIONED_KEY, expected.versioned]);
        return result.changes === 1 ? revision : null;
    }

    return {
        read,
        publish: (expected, batch) => replace(expected, 'ready', batch),
        // Internal only: write a tombstone rather than deleting the row. This does not turn
        // generation off; it clears displayed copy and invalidates any pending generation.
        async reset() {
            for (let attempt = 0; attempt < 3; attempt++) {
                const revision = await replace(await read(), 'reset');
                if (revision !== null) return revision;
            }
            throw new Error('hero slogan reset conflicted');
        },
    };
}

// Versions come from durable compare-and-set, never a browser/host clock. A read failure,
// missing row or malformed batch cannot undo a previously observed ready batch or reset.
function createSloganReader(readSnapshot) {
    let last = null;
    let issued = 0;
    let observedLegacy = 0;
    return async function readSlogans() {
        const reading = ++issued;
        try {
            const { record: s } = await readSnapshot();
            if (last?.revision != null && (s.revision == null || s.revision <= last.revision)) return last;
            if (s.state === 'reset') return last = { state: 'reset', revision: s.revision };
            if (s.state !== 'ready') return last || s;

            const audiences = Array.isArray(s.audiences) ? [...new Set(s.audiences.filter(a => typeof a === 'string').map(_cleanAudience)
                .filter(a => a && a.length <= 60 && publicOk(a)))] : [];
            const quips = Array.isArray(s.quips) ? [...new Set(s.quips.filter(q => typeof q === 'string' && q.trim() && q.length <= 120 && publicOk(q)))] : [];
            const at = Number(s.updated_at);
            const updatedAt = Number.isSafeInteger(at) && at > 0 ? at : null;
            if (s.revision == null) {
                if (reading < observedLegacy || (last?.updatedAt && (!updatedAt || updatedAt < last.updatedAt))) return last;
                observedLegacy = reading;
                if (last?.updatedAt && updatedAt === last.updatedAt) return last;
            }
            if ((audiences.length < 4 && quips.length < 4) || (s.revision != null && !updatedAt)) {
                return last || { state: 'unavailable', revision: null };
            }
            last = {
                state: 'ready',
                revision: s.revision,
                audiences: audiences.length >= 4 ? audiences : last?.audiences,
                quips: quips.length >= 4 ? quips : last?.quips,
                updatedAt,
            };
        } catch { /* a failed read cannot replace known state */ }
        return last || { state: 'unavailable', revision: null };
    };
}

module.exports = { createSloganReader, createSloganStore };
