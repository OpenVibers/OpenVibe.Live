'use strict';

const suggestions = require('./title-suggestions');
const { boundedText, safeText } = suggestions;
const VERSION_HEADER = 'X-OpenVibe-Auto-Title';
const SETTINGS_PATH = '/managed/:id/auto-title';
const SUGGESTIONS_PATH = '/managed/:id/title-suggestions';
const MODES = new Set(['auto', 'lock']);
const SIGNALS = new Set(['frame','transcript','sound','chat','rundown','chapter']);
const SOURCES = new Set(['streamer','start','auto']);
const owns = (obj, key) => Object.hasOwn(obj || {}, key);
const instructionsText = value => boundedText(typeof value === 'string' ? value.replace(/[\t\r\n]+/g, ' ') : value, 600);
const SETTINGS_KEYS = new Set(['enabled', 'mode', 'seed_title', 'keyword', 'instructions', 'every_minutes']);
const WINDOW_MS = 10 * 60 * 1000;
const rollout = require('./auto-title-v2-rollout');
const enabled = rollout.enabled;
const unavailable = () => new TitleProblem(409, 'Auto title v2 is unavailable');
const v2Write = req => req.get(VERSION_HEADER) || ['mode', 'seed_title', 'keyword'].some(key => owns(req.body, key));

function positiveId(raw) {
    if (!/^[1-9]\d{0,15}$/.test(String(raw || ''))) return null;
    const id = Number(raw);
    return Number.isSafeInteger(id) ? id : null;
}

function validateSettings(body) {
    if (!body || typeof body !== 'object' || Array.isArray(body)) return null;
    if (Object.keys(body).some(key => !SETTINGS_KEYS.has(key))) return null;
    const patch = {};
    if (owns(body, 'enabled')) {
        if (typeof body.enabled !== 'boolean') return null;
        patch.enabled = body.enabled;
    }
    if (owns(body, 'mode')) {
        if (!MODES.has(body.mode)) return null;
        patch.mode = body.mode;
    }
    for (const [key, max] of [['seed_title', 80], ['keyword', 68], ['instructions', 600]]) {
        if (!owns(body, key)) continue;
        // An explicit clear is not the same thing as an omitted setting.
        const text = body[key] === null ? '' : key === 'instructions' ? instructionsText(body[key]) : boundedText(body[key], max);
        if (text === null || (text && key !== 'instructions' && !safeText(text, max, 1))) return null;
        patch[key] = text;
    }
    // N-1 workspace sends this along with instructions. Never let a legacy timer value control v2.
    if (owns(body, 'every_minutes') && (!Number.isInteger(body.every_minutes) || body.every_minutes < 3 || body.every_minutes > 120)) return null;
    return Object.keys(patch).length ? patch : null;
}

function validateQuery(query) {
    const limit = query.limit === undefined ? 8 : typeof query.limit === 'string' && /^(?:[6-9]|10)$/.test(query.limit) ? Number(query.limit) : null;
    if (!limit) return null;
    const keyword = query.keyword === undefined ? undefined : boundedText(query.keyword, 68);
    if (keyword === null || (keyword && !safeText(keyword, 68, 1))) return null;
    let zone = 'UTC';
    if (query.time_zone !== undefined) {
        if (typeof query.time_zone !== 'string' || !/^[A-Za-z0-9_+/-]{1,80}$/.test(query.time_zone)) return null;
        try { zone = new Intl.DateTimeFormat('en', { timeZone: query.time_zone }).resolvedOptions().timeZone; } catch { return null; }
    }
    return { keyword, limit, zone };
}

function timestamp(value) {
    if (typeof value !== 'string' && !(value instanceof Date)) return null;
    const ms = value instanceof Date ? value.getTime() : Date.parse(value);
    return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
}

function project(settings) {
    const signal = settings.last_signal;
    return {
        enabled: settings.enabled === true,
        mode: MODES.has(settings.mode) ? settings.mode : 'auto',
        seed_title: boundedText(settings.seed_title, 80) || '',
        keyword: boundedText(settings.keyword, 68) || '',
        next_check_at: timestamp(settings.next_check_at),
        last_signal: SIGNALS.has(signal?.kind) && timestamp(signal.at) ? { kind: signal.kind, at: timestamp(signal.at) } : null,
        history: (Array.isArray(settings.history) ? settings.history : []).slice(0, 20).flatMap(item => {
            const title = boundedText(item?.title, 140);
            if (!title || !SOURCES.has(item.source)) return [];
            return [{ title, source: item.source, at: timestamp(item.at), reason: safeText(item.reason, 160) || null }];
        }),
        // Existing creator editor needs to read the instructions it writes. Legacy cadence isn't v2 cadence.
        instructions: instructionsText(settings.instructions) || '',
    };
}

function limiter({ now = Date.now } = {}) {
    const buckets = new Map();
    return (id) => {
        const at = now();
        for (const [key, b] of buckets) if (!b.busy && at - b.start >= WINDOW_MS) buckets.delete(key);
        let entry = buckets.get(id);
        if (!entry) {
            if (buckets.size >= 2048) return null;
            buckets.set(id, entry = { start: at, count: 0, busy: false });
        }
        if (entry.busy || entry.count >= 6) return null;
        entry.count++; entry.busy = true;
        return () => { entry.busy = false; };
    };
}

class TitleProblem extends Error {
    constructor(status, message) { super(message); this.status = status; }
}

const missing = () => new TitleProblem(404, 'Managed stream not found');

/** Shared domain surface for HTTP or a separately authenticated owner-scoped agent tool. */
function createManagedTitleService({
    db = require('../db/database'), settingsService, completeTitle, suggest = suggestions.suggest,
    allow = limiter(), v2 = enabled(), allows = rollout.allows,
} = {}) {
    const svc = () => settingsService || require('./auto-title-v2');
    const owner = async (actor, rawSlotId, { lockGrant = false } = {}) => {
        if (!v2) throw unavailable();
        const ownerId = positiveId(actor?.id);
        const id = positiveId(rawSlotId);
        if (!ownerId) throw new TitleProblem(401, 'Authentication required');
        if (!id) throw new TitleProblem(400, 'Invalid managed stream ID');
        const slot = await db.getManagedStreamById(id);
        // Staff moderation alone does not grant access to creator AI settings or use of their budget.
        if (!slot || positiveId(slot.user_id) !== ownerId) throw missing();
        if (actor.tokenId != null) {
            // Auth hands us a validated token ID, never its secret. Re-check ongoing scope on long requests
            // so a revoked integration cannot get a late private answer.
            const grant = await db.get('SELECT scopes, expires_at FROM api_tokens WHERE id = ? AND user_id = ? AND is_active = 1' + (lockGrant ? ' FOR SHARE' : ''),
                [actor.tokenId, ownerId]);
            let scopes;
            try { scopes = grant && (Array.isArray(grant.scopes) ? grant.scopes : JSON.parse(grant.scopes)); } catch { /* invalid stored grant */ }
            if (!Array.isArray(scopes) || !scopes.includes('stream') || (grant.expires_at != null && !(Date.parse(grant.expires_at) > Date.now()))) throw missing();
        }
        if (!allows(ownerId)) throw unavailable();
        return slot;
    };
    return {
        async get({ actor, slotId }) {
            const slot = await owner(actor, slotId);
            const settings = await svc().settingsOf(slot.id, slot.user_id);
            if (!settings) throw missing();
            await owner(actor, slotId);
            return project(settings);
        },
        async set({ actor, slotId, settings }) {
            const write = async () => {
                const slot = await owner(actor, slotId, { lockGrant: actor?.tokenId != null });
                const patch = validateSettings(settings);
                if (!patch) throw new TitleProblem(400, 'Invalid auto title settings');
                const saved = await svc().saveSettings(slot.id, slot.user_id, patch);
                if (!saved) throw missing();
                await owner(actor, slotId);
                return project(saved);
            };
            // Revoking a stream token and changing owner settings serialize on the same grant row.
            return actor?.tokenId != null ? db.tx(write) : write();
        },
        async suggest({ actor, slotId, keyword, limit, time_zone }) {
            const slot = await owner(actor, slotId);
            const args = validateQuery({ keyword, limit: Number.isInteger(limit) ? String(limit) : limit, time_zone });
            if (!args) throw new TitleProblem(400, 'Use a safe keyword, a limit between 6 and 10, and a valid time zone');
            const release = allow(positiveId(slot.user_id));
            if (!release) throw new TitleProblem(429, 'Try title suggestions again in a minute');
            try {
                const settings = await svc().settingsOf(slot.id, slot.user_id);
                if (!settings) throw missing();
                const anchoredComplete = typeof completeTitle === 'function' ? async (input) => {
                    await owner(actor, slotId);
                    return completeTitle(input);
                } : undefined;
                const result = await suggest({ slot, settings, ...args }, { db, completeTitle: anchoredComplete });
                await owner(actor, slotId);
                return { suggestions: result };
            } finally { release(); }
        },
    };
}

function mount(router, { requireAuth, v2 = enabled(), pilot = rollout.pilot(), allows = rollout.allows, log = console, service: sharedService, ...deps }) {
    const noStore = (_req, res, next) => { res.set('Cache-Control', 'no-store'); next(); };
    // An upgraded but dark node must never let a v2 client silently update legacy enabled/settings.
    if (!v2) {
        router.put(SETTINGS_PATH, (req, res, next) => {
            if (v2Write(req)) {
                return res.set('Cache-Control', 'no-store').status(409).json({ error: 'Auto title v2 is unavailable' });
            }
            return next();
        });
        return;
    }
    const service = sharedService || createManagedTitleService({ ...deps, v2, allows });
    const grant = (req, res, next) => {
        if (req.authSource === 'api_token' && !(req.tokenScopes || []).includes('stream')) {
            return res.status(403).json({ error: 'Stream permission required' });
        }
        // A credentialed GET may cost the creator: don't allow another site to force one via their cookies.
        if (!req.get('Authorization')?.startsWith('Bearer ') && ['cross-site', 'same-site'].includes(req.get('Sec-Fetch-Site'))) {
            return res.status(403).json({ error: 'Open this from Live' });
        }
        return next();
    };
    // Apply the owner gate even for a supplied service, so HTTP and an injected
    // service cannot disagree about who is inside the rollout.
    const enforceRollout = async (input) => {
        const ownerId = positiveId(input.actor?.id);
        if (ownerId && allows(ownerId)) return;
        const id = positiveId(input.slotId);
        if (!ownerId) throw new TitleProblem(401, 'Authentication required');
        if (!id) throw new TitleProblem(400, 'Invalid managed stream ID');
        const db = deps.db || require('../db/database');
        const slot = await db.getManagedStreamById(id);
        if (!slot || positiveId(slot.user_id) !== ownerId) throw missing();
        throw unavailable();
    };
    const fallback = (req, _res, next) => {
        const ownerId = positiveId(req.user?.id);
        const marked = req.method === 'PUT' ? v2Write(req) : req.get(VERSION_HEADER);
        if (pilot && ownerId && !allows(ownerId) && !marked) return next('route');
        return next();
    };
    const route = (action) => async (req, res) => {
        try {
            const input = { actor: req.user, slotId: req.params.id };
            await enforceRollout(input);
            const result = await action(req, input);
            // CORS only reaches existing allowed origins; expose this non-sensitive version
            // marker so browser SDKs can prove v2 before they do a settings mutation.
            return res.set(VERSION_HEADER, '2').append('Access-Control-Expose-Headers', VERSION_HEADER).json(result);
        }
        catch (err) {
            if (err instanceof TitleProblem) {
                if (err.status === 429) res.set('Retry-After', '60');
                return res.status(err.status).json({ error: err.message });
            }
            log.warn('[ManagedTitle] request failed');
            return res.status(503).json({ error: 'Stream title settings are unavailable right now' });
        }
    };
    router.get(SETTINGS_PATH, noStore, requireAuth, fallback, grant, route((_req, input) => service.get(input)));
    router.put(SETTINGS_PATH, noStore, requireAuth, fallback, grant, route((req, input) => service.set({ ...input, settings: req.body })));
    // Express otherwise services HEAD through the budget-bearing GET.
    router.head(SUGGESTIONS_PATH, noStore, (_req, res) => res.set('Allow', 'GET').sendStatus(405));
    router.get(SUGGESTIONS_PATH, noStore, requireAuth, grant, route((req, input) => service.suggest({
        ...input, keyword: req.query.keyword, limit: req.query.limit, time_zone: req.query.time_zone,
    })));
}

module.exports = { mount, enabled, createManagedTitleService, VERSION_HEADER, _test: { limiter, project, validateQuery, validateSettings } };
