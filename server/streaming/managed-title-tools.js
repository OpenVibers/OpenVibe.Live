'use strict';

// Host-independent MCP tool adapter for the approved managed-title service. It does not create
// a route, add a discovery record, issue a credential, or look up a slot itself. Only a future
// authenticated host can supply the Live auth context, never tools/call arguments. Use the same
// createManagedTitleService instance as the managed HTTP routes, including its owner budget.
const SUGGEST = 'live.title.suggest';
const SET = 'live.title.set';
const SLOT = { type: 'integer', minimum: 1, maximum: Number.MAX_SAFE_INTEGER, description: 'The managed stream slot ID, not a session ID.' };
const text = (maxLength) => ({ type: ['string', 'null'], maxLength });
const config = {
    enabled: { type: 'boolean' },
    mode: { type: 'string', enum: ['auto', 'lock'] },
    seed_title: text(80), keyword: text(68), instructions: text(600),
};
const spec = (name, description, properties, { required = [], destructiveHint = false } = {}) => ({
    name, description,
    inputSchema: { type: 'object', properties: { slot_id: SLOT, ...properties }, required: ['slot_id', ...required], additionalProperties: false },
    // Suggestions do not change the title, but may spend the creator's AI allowance.
    annotations: { readOnlyHint: false, destructiveHint, idempotentHint: false, openWorldHint: false },
});
const TOOLS = [
    spec(SUGGEST, 'Suggest titles for one of your Live slots. This may use your AI allowance and does not apply a title.', {
        keyword: { type: 'string', maxLength: 68 },
        limit: { type: 'integer', minimum: 6, maximum: 10, default: 8 },
    }),
    spec(SET, 'Update your managed Live slot’s auto-title policy. Apply only after the owner approves the changes. This does not start a broadcast.', {
        settings: { type: 'object', minProperties: 1, additionalProperties: false, properties: config },
    }, { required: ['settings'], destructiveHint: true }),
];
const SAFE_ERRORS = new Map([
    [400, 'Invalid title settings or keyword'], [401, 'Sign in to Live first'],
    [403, 'Stream permission required'], [404, 'Managed stream not found'],
    [409, 'Managed auto title is unavailable'], [429, 'Try title suggestions again later'],
]);

const object = value => !!value && typeof value === 'object' && [Object.prototype, null].includes(Object.getPrototypeOf(value));
const keys = (value, allowed) => object(value) && Object.keys(value).every(key => allowed.includes(key));
const own = (value, key) => Object.hasOwn(value, key);
const positive = value => /^[1-9]\d{0,15}$/.test(String(value)) && Number.isSafeInteger(Number(value));
const failure = (status, message) => ({
    isError: true, structuredContent: { status }, content: [{ type: 'text', text: message }],
});

function authStatus(ctx) {
    if (!ctx?.user || !positive(ctx.user.id)) return 401;
    if (ctx.user.is_banned || !['network', 'api_token'].includes(ctx.authSource)) return 403;
    if (ctx.authSource === 'api_token' && !(Array.isArray(ctx.tokenScopes) && ctx.tokenScopes.includes('stream'))) return 403;
    return 0;
}

function createManagedTitleTools(service) {
    if (!service || typeof service.suggest !== 'function' || typeof service.set !== 'function') {
        throw new TypeError('The managed title owner service is required');
    }
    return {
        // A host must also gate discovery on the same rollout flag before listing these tools.
        list(ctx) { return authStatus(ctx) ? [] : structuredClone(TOOLS); },
        async call(name, args, ctx) {
            if (name !== SUGGEST && name !== SET) return failure(404, 'Unknown tool');
            const auth = authStatus(ctx);
            if (auth) return failure(auth, auth === 401 ? 'Sign in to Live first' : 'Stream permission required');
            if (!keys(args, name === SUGGEST ? ['slot_id', 'keyword', 'limit'] : ['slot_id', 'settings'])
                || !own(args, 'slot_id') || !Number.isSafeInteger(args.slot_id) || args.slot_id < 1) {
                return failure(400, 'Use a managed Live slot ID and the documented fields');
            }

            // The service validates settings, user text, current slot ownership and budget again,
            // exactly as it does on the REST paths. Never take actor, scope or owner from args.
            const input = { actor: ctx.user, slotId: args.slot_id };
            if (name === SUGGEST) {
                if (own(args, 'keyword') && typeof args.keyword !== 'string') return failure(400, 'Keyword must be text');
                if (own(args, 'limit') && (!Number.isInteger(args.limit) || args.limit < 6 || args.limit > 10)) {
                    return failure(400, 'Use a limit between six and ten');
                }
                input.keyword = args.keyword;
                input.limit = args.limit ?? 8;
            } else {
                if (!own(args, 'settings') || !keys(args.settings, Object.keys(config)) || !Object.keys(args.settings).length) {
                    return failure(400, 'Supply at least one documented auto-title setting');
                }
                input.settings = { ...args.settings };
            }

            try {
                const value = await (name === SUGGEST ? service.suggest(input) : service.set(input));
                return { structuredContent: value, content: [{ type: 'text', text: JSON.stringify(value) }] };
            } catch (err) {
                const status = SAFE_ERRORS.has(err?.status) ? err.status : 503;
                return failure(status, SAFE_ERRORS.get(status) || 'Managed titles are unavailable right now');
            }
        },
    };
}

module.exports = { createManagedTitleTools };
