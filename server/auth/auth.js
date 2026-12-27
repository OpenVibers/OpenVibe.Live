/**
 * OpenVibe.Live — JWT Auth Middleware
 * All authentication is handled via OpenVibe.Network RS256 tokens, checked by openvibe-sdk/auth.
 * Users sign in on openvibe.network and are redirected back via OAuth2.
 * Local user records are resolved via linked_accounts.
 */
const { createNetworkKeys, verifyUserToken } = require('openvibe-sdk/auth');
const fs = require('fs');
const path = require('path');
const nodeUrl = require('url');
const { v4: uuidv4 } = require('uuid');
const db = require('../db/database');

// ── OpenVibe.Network signing keys (RS256 verification) ──────────
// openvibe-sdk/auth createNetworkKeys: the key file when there is one (as before), else Network's JWKS, with a
// rotation honoured on an unknown kid and the last good keys kept through an outage. Nothing is fetched at module
// load: the JWKS (when used) loads on the first verification, or at boot through startNetworkKeys().
let networkKeys = null;
let keySource = null;

// The issuer is the public-facing URL of openvibe.network (the SSO provider).
// It's initialized from env or registry after config loads; we read it lazily
// at verify-time so config.refreshRegistry() updates are picked up automatically.
const config = require('../config');
function getNetworkIssuer() {
    return config.openvibeToolsUrl || process.env.OV_NETWORK_URL || 'https://openvibe.network';
}

function loadNetworkPublicKey() {
    const keyPaths = [
        process.env.OV_NETWORK_PUBLIC_KEY,
        require('../paths').data('keys', 'openvibe-tools-public.pem'),
        '/opt/openvibe/openvibe-tools/data/keys/public.pem',
    ].filter(Boolean);

    let pem = null;
    keySource = null;
    for (const p of keyPaths) {
        try {
            if (fs.existsSync(p)) {
                pem = fs.readFileSync(p, 'utf8');
                keySource = p;
                break;
            }
        } catch { /* try next */ }
    }
    if (networkKeys) networkKeys.stop();
    networkKeys = createNetworkKeys({ network: config.openvibeToolsInternalUrl || process.env.OV_NETWORK_INTERNAL_URL || 'http://127.0.0.1:4000', publicKey: pem, log: console });
    if (pem) console.log(`[Auth] Loaded openvibe.network public key from ${keySource}`);
    else console.log(`[Auth] No openvibe.network key file: verifying against Network's JWKS (${networkKeys.url})`);
}
loadNetworkPublicKey();

/** Boot (never a drill): load Network's JWKS now and keep it fresh, when there is no key file. */
function startNetworkKeys() { networkKeys.start().catch(() => { /* logged by the JWKS client */ }); }


/**
 * Verify a openvibe.network RS256 JWT token.
 * Returns decoded payload or null.
 */
// verifyUserToken refuses what is not a person's session though Network signs it with the same key: a typed token
// (`typ`/`purpose`: a FedCM assertion, a realtime ticket, an export token) and a service/app principal token.
async function verifyToken(token) {
    const r = await verifyTokenWithReason(token);
    return r.ok ? r.decoded : null;
}

/**
 * Like verifyToken but returns the error name for diagnostics.
 * For WS auth logging only.
 */
async function verifyTokenWithReason(token) {
    let decoded;
    try {
        decoded = await verifyUserToken(String(token || ''), { ...networkKeys.verifyOptions, issuer: getNetworkIssuer() });
    } catch (err) {
        // openvibe-sdk/auth codes: token.malformed, token.bad_signature, token.expired, token.not_user, token.no_key, …
        return { ok: false, reason: (err && err.code) || 'token.invalid', message: err && err.message };
    }
    // Signed out everywhere / password changed / banned since this token was issued (WS-B task 4).
    if (await require('./revocations').isRevoked(decoded)) return { ok: false, reason: 'revoked' };
    return { ok: true, decoded };
}

// Keep the local user's role + profile fields in sync with the openvibe.network SSO token
// on EVERY auth — not just at account creation — so role changes (e.g. an admin grant
// in openvibe.network/admin) propagate. Only writes when a value actually changed. The local
// `is_owner` flag is NOT in the token and is never touched here.
const _ROLE_RANK = { user: 0, streamer: 1, global_mod: 2, admin: 3 };

async function _syncSsoUserFields(user, decoded) {
    if (!user || !decoded) return user;
    // A token can predate a rename. Only a signed, versioned Network event can
    // move an existing channel. In particular, an old token cannot move it back.
    const updates = [];
    const params = [];
    if (decoded.avatar_url && decoded.avatar_url !== user.avatar_url) { updates.push('avatar_url = ?'); params.push(decoded.avatar_url); }
    if (decoded.profile_color && decoded.profile_color !== user.profile_color) { updates.push('profile_color = ?'); params.push(decoded.profile_color); }
    // An old access token cannot reinstate permissions an event took away.
    // A projected role outranks token metadata; is_owner remains local.
    if (decoded.role && Object.hasOwn(_ROLE_RANK, decoded.role)
        && _ROLE_RANK[decoded.role] > (_ROLE_RANK[user.role] ?? 0)) {
        const projected = decoded.subject_id ? await require('./subject-projection').get(decoded.subject_id) : null;
        if ((!projected || projected.role === decoded.role) && !projected?.banned) {
            updates.push('role = ?'); params.push(decoded.role);
        }
    }
    if (decoded.is_test === true && !Number(user.is_test)) updates.push('is_test = 1');
    if (!updates.length) return user;
    try {
        params.push(user.id);
        await db.getDb().prepare(`UPDATE users SET ${updates.join(', ')} WHERE id = ?`).run(...params);
        return await db.getUserById(user.id);
    } catch { return user; }
}

const SUBJECT_RE = /^usr_[0-9A-HJKMNP-TV-Z]{26}$/;

/**
 * Read-only twin of resolveNetworkUser for direct person reads (e.g. Media forwarding a person token to the
 * transcript source): verify an existing linked account and return it without creating, linking, backfilling or
 * updating any local user/linked_accounts row. Missing/unlinked/ambiguous accounts answer null; the caller's own
 * access check remains authoritative.
 */
async function resolveNetworkUserReadOnly(decoded) {
    if (!decoded) return null;
    const id = String(decoded.sub ?? decoded.id ?? '');
    const sid = decoded.subject_id;
    if (!id || (decoded.id != null && String(decoded.id) !== id) || (sid != null && !SUBJECT_RE.test(String(sid)))) return null;
    // Check conflicts against both the stored subject and the incoming token subject: a legacy link with a
    // null subject must not let a token claim a subject another linked account already holds. A failed read throws
    // (like resolveNetworkUser): the ban page answers "try again" for it, never "signed out".
    const row = await db.get(`SELECT l.user_id, l.subject_id,
        EXISTS(SELECT 1 FROM linked_accounts other WHERE other.service = 'network'
        AND other.id != l.id AND (other.user_id = l.user_id OR other.subject_id = l.subject_id
        OR other.subject_id = ?)) AS ambiguous
        FROM linked_accounts l WHERE l.service = 'network' AND l.service_user_id = ?`, [sid || null, id]);
    if (!row || row.ambiguous || (row.subject_id && sid && row.subject_id !== sid)) return null;
    const user = await db.getUserById(row.user_id);
    // Preserve the banned row: each caller enforces its own rule (/banned needs the row to set the cookie;
    // optionalAuthReadOnly refuses to attach it; ban-request keeps it for /banned and /banned/continue).
    if (!user) return null;
    if (sid || row.subject_id) user.subject_id = sid || row.subject_id;
    return user;
}

/** Never bind a legacy account, or let someone sign in, by matching a mutable username. */
async function resolveNetworkUser(decoded) {
    if (!decoded) return null;
    const id = String(decoded.sub ?? decoded.id ?? '');
    const sid = decoded.subject_id;
    if (!id || (decoded.id != null && String(decoded.id) !== id) || (sid != null && !SUBJECT_RE.test(String(sid)))) return null;
    const link = () => db.get(`SELECT l.user_id, l.subject_id,
        EXISTS(SELECT 1 FROM linked_accounts other WHERE other.service = 'network'
        AND other.id != l.id AND (other.user_id = l.user_id OR other.subject_id = l.subject_id)) AS ambiguous
        FROM linked_accounts l WHERE l.service = 'network' AND l.service_user_id = ?`, [id]);
    const fromLink = async (row) => {
        if (!row || row.ambiguous || (row.subject_id && sid && row.subject_id !== sid)) return null;
        if (sid && !row.subject_id) {
            // A concurrent subject backfill must agree. Never overwrite a different subject.
            await require('./identity-sync').noteSubject(row.user_id, id, sid);
            const committed = await link();
            if (!committed || committed.ambiguous || committed.subject_id !== sid || committed.user_id !== row.user_id) return null;
        }
        const user = await _syncSsoUserFields(await db.getUserById(row.user_id), { ...decoded, subject_id: sid || row.subject_id });
        if (user && (sid || row.subject_id)) user.subject_id = sid || row.subject_id;
        return user;
    };
    const existing = await link();
    if (existing) return fromLink(existing);

    // First sign-in may follow a rename made before Live saw this person. Resolve by
    // immutable ID when the Network client is configured, never a name from a stale JWT.
    let identity = decoded;
    let subject = sid || null;
    if (require('../net/network-principal').configured() && /^[1-9][0-9]*$/.test(id)) {
        try {
            const response = await require('./identity-sync').networkPost('/internal/identity/resolve-batch',
                { system: 'network', type: 'user', ids: [id] });
            const item = response.ok && (await response.json()).results?.[id];
            if (!item || item.banned || String(item.network_user_id) !== id || item.subject?.type !== 'user'
                || !SUBJECT_RE.test(String(item.subject.id)) || (sid && sid !== item.subject.id)) return null;
            subject = item.subject.id;
            identity = item;
        } catch { return null; }
    }
    const handles = require('./usernames');
    if (typeof identity.username !== 'string' || !handles.NAME_RE.test(identity.username)) return null;
    const username = identity.username.toLowerCase();
    if (process.env.LIVE_NETWORK_HANDLES === '1' && process.env.NODE_ENV === 'production' && (!subject || identity === decoded)) return null;
    try {
        const row = await db.tx(async () => {
            const current = await link();
            if (current) return current;
            // Collisions (including a legacy account with no immutable link) require
            // review: do not silently merge, or create a second user for this subject.
            if (subject && await db.get("SELECT 1 FROM linked_accounts WHERE service = 'network' AND subject_id = ?", [subject])) return null;
            if (await db.getUserByUsername(username)) return null;
            const { lastInsertRowid } = await db.createUser({
                username, display_name: handles.display(username, identity.display_name),
                stream_key: uuidv4().replace(/-/g, ''),
            });
            if (decoded.bio) await db.run('UPDATE users SET bio = ? WHERE id = ?', [decoded.bio, lastInsertRowid]);
            // Deliberately not ON CONFLICT DO NOTHING: a competing first sign-in must
            // roll back this insert and resolve the committed winner by provider ID.
            await db.run(`INSERT INTO linked_accounts (user_id, service, service_user_id, service_username, subject_id)
                VALUES (?, 'network', ?, ?, ?)`, [lastInsertRowid, id, username, subject]);
            return { user_id: lastInsertRowid, subject_id: subject };
        }, { isolation: 'serializable' });
        return await fromLink(row);
    } catch (err) {
        if ((err.code || err.cause?.code) === '23505') return fromLink(await link());
        console.warn('[Auth] first sign-in could not be completed');
        return null;
    }
}

/**
 * Try to authenticate via API token (hbt_xxx format)
 * Returns { user, scopes } or null
 */
async function authenticateApiToken(rawToken) {
    if (!rawToken || !rawToken.startsWith('hbt_')) return null;
    const user = await db.validateApiToken(rawToken);
    if (!user) return null;
    return user;
}

/** Read-only twin of authenticateApiToken: verifies an API token without updating last_used_at. */
async function authenticateApiTokenReadOnly(rawToken) {
    if (!rawToken || !rawToken.startsWith('hbt_')) return null;
    return (await db.validateApiTokenReadOnly(rawToken)) || null;
}

/**
 * What an hbt_ API token may do over REST, by scope.
 *
 * Scopes were stored and shown in the token UI but never checked, so a "read" chat-bot token could
 * cash out, delete VODs, or — held by an admin — call every /api/admin route. The rule now:
 *   - money, staff and credential routes refuse API tokens outright (a money route outside these prefixes, such as
 *     restream places' buy and stop, is listed by its own path; money-authority.guardWrite refuses tokens too, and a
 *     paid media request refuses them in media-queue.addRequest);
 *   - reads (GET/HEAD) need any scope;
 *   - writes need the scope that covers the area, and areas with no scope refuse tokens.
 * Session (JWT) auth is unaffected.
 */
const TOKEN_DENIED_PREFIXES = ['/api/admin', '/api/mod', '/api/funds', '/api/payments', '/api/auth/stream-key', '/api/auth/tokens', '/api/cosmetics', '/api/analytics',
    '/api/restream/places/buy', '/api/restream/places/stop'];
const TOKEN_WRITE_SCOPES = [
    ['/api/chat', ['chat']], ['/api/dm', ['chat']], ['/api/emotes', ['chat']], ['/api/sounds', ['chat']], ['/api/tts', ['chat']],
    ['/api/streams', ['stream']], ['/api/restream', ['stream']], ['/api/robotstreamer', ['stream']], ['/api/thumbnails', ['stream']],
    ['/api/vods', ['stream']], ['/api/clips', ['stream']], ['/api/media', ['stream', 'chat']],
];
/** The path Express routes by, as its parseurl finds it: a plain `/…` target up to its `?`, anything else through
 *  url.parse. An absolute-form target (`GET http://host/api/admin/x HTTP/1.1`, which Node accepts) routes as
 *  /api/admin/x, so the gate must weigh that path too, not the string `http://host/…`. */
function routedPath(raw) {
    const s = String(raw || '');
    if (s.startsWith('/') && !/[\t\n\f\r #\u00a0\ufeff]/.test(s)) return s.split('?')[0];
    try { return nodeUrl.parse(s).pathname || ''; } catch { return ''; }
}
/** The spellings of one request path the token gate weighs, all lowercased (Express routes are case-insensitive):
 *  - raw: the path Express routes by (routedPath), which for an origin-form target is the path as sent and as nginx
 *    passes it on;
 *  - segments: split on literal `/` first, then each segment decoded on its own, so an encoded `%2F` stays inside its
 *    segment (a route parameter) and `..` is kept as it is, because Express does not resolve it;
 *  - resolved: decoded, doubled slashes collapsed and dot segments resolved, the way a client or proxy might.
 * A refused prefix in ANY spelling refuses the token, and a write needs its scope in every decoded spelling, so an
 * encoded `..` cannot carry a staff route (e.g. /api/admin/ai/explorer/42%2F..%2F..%2F..%2F..%2Fx) out of its prefix. */
function tokenGatePaths(raw) {
    const path = routedPath(raw).toLowerCase();
    const decode = (s) => { try { return decodeURIComponent(s); } catch { return s; } };
    const segments = '/' + path.split('/').filter(Boolean).map(decode).join('/');
    const parts = [];
    for (const seg of decode(path).replace(/\\/g, '/').split('/')) {
        if (!seg || seg === '.') continue;
        if (seg === '..') { parts.pop(); continue; }
        parts.push(seg);
    }
    return { raw: path, segments, resolved: '/' + parts.join('/') };
}
function apiTokenAllows(req, scopes) {
    const { raw, segments, resolved } = tokenGatePaths(req.originalUrl || req.url || '');
    const under = (path, prefix) => path === prefix || path.startsWith(prefix + '/');
    if ([raw, segments, resolved].some((path) => TOKEN_DENIED_PREFIXES.some((prefix) => under(path, prefix)))) return false;
    const list = Array.isArray(scopes) ? scopes : [];
    if (req.method === 'GET' || req.method === 'HEAD') return list.length > 0;
    const granted = (path) => {
        const rule = TOKEN_WRITE_SCOPES.find(([prefix]) => under(path, prefix));
        return !!rule && rule[1].some((sc) => list.includes(sc));
    };
    return granted(segments) && granted(resolved);
}

/**
 * The Network access token this request was signed in with: the one credential requireAuth (or optionalAuth) verified
 * and resolved to req.user. A route that calls Network as the person forwards this and nothing else, never a token it
 * reads again from the headers itself: the headers can carry a second credential (another person's cookie beside a
 * header in another case, or the other way round) that was never checked here.
 */
const verifiedTokens = new WeakMap();
const verifiedNetworkToken = (req) => (req && verifiedTokens.get(req)) || null;

/**
 * Express middleware — requires valid openvibe.network JWT or API token
 * Resolves to local user via linked_accounts (auto-creates if needed).
 */
async function requireAuth(req, res, next) {
    const token = extractToken(req);
    if (!token) {
        return res.status(401).json({ error: 'Authentication required' });
    }

    // Try API token first (hbt_ prefix)
    const apiUser = await authenticateApiToken(token);
    if (apiUser) {
        if (apiUser.is_banned) {
            return res.status(403).json({ error: 'Account is banned' });
        }
        if (!apiTokenAllows(req, apiUser.scopes)) {
            return res.status(403).json({ error: 'This API token\'s scopes do not allow this request' });
        }
        req.user = apiUser;
        req.authSource = 'api_token';
        req.tokenScopes = apiUser.scopes || [];
        return next();
    }

    // Fall back to openvibe.network JWT
    const decoded = await verifyToken(token);
    if (!decoded) {
        return res.status(401).json({ error: 'Invalid or expired token' });
    }

    const user = await resolveNetworkUser(decoded);
    if (!user) {
        return res.status(401).json({ error: 'Unable to resolve account' });
    }
    if (user.is_banned) {
        return res.status(403).json({ error: 'Account is banned', reason: user.ban_reason });
    }

    req.user = user;
    req.authSource = 'network';
    verifiedTokens.set(req, token);
    next();
}

/**
 * Express middleware — optional auth without account mutations (read-only linked-account lookup only). Used by
 * direct person reads such as Media forwarding its caller's token to /api/chat-ai/vod-transcripts: verifying the
 * token must never create, link or update a local Live account; the forwarded token's own ACL check stays intact.
 */
async function optionalAuthReadOnly(req, res, next) {
    const token = extractToken(req);
    // API-token validation records last_used_at (a write), and this read route never uses req.user (the caller's
    // forwarded Authorization goes straight to Media's ACL check), so only a person token is resolved here, without
    // any account/link/profile update.
    if (token && !token.startsWith('hbt_')) {
        try {
            const decoded = await verifyToken(token);
            if (decoded) {
                const user = await resolveNetworkUserReadOnly(decoded);
                if (user && !user.is_banned) {
                    req.user = user;
                    req.authSource = 'network';
                    req.authReadOnly = true;
                    verifiedTokens.set(req, token);
                }
            }
        } catch { /* optional identity only: access checks decide the read */ }
    }
    next();
}

/**
 * Express middleware — optional auth (attaches user if token present)
 */
async function optionalAuth(req, res, next) {
    const token = extractToken(req);
    if (token) {
        // Try API token first
        const apiUser = await authenticateApiToken(token);
        if (apiUser && !apiUser.is_banned && apiTokenAllows(req, apiUser.scopes)) {
            req.user = apiUser;
            req.authSource = 'api_token';
            req.tokenScopes = apiUser.scopes || [];
        } else {
            const decoded = await verifyToken(token);
            if (decoded) {
                const user = await resolveNetworkUser(decoded);
                if (user && !user.is_banned) {
                    req.user = user;
                    req.authSource = 'network';
                    verifiedTokens.set(req, token);
                }
            }
        }
    }
    next();
}

/**
 * Express middleware — requires admin role
 */
async function requireAdmin(req, res, next) {
    await requireAuth(req, res, () => {
        if (!require('./permissions').isAdmin(req.user)) {
            return res.status(403).json({ error: 'Admin access required' });
        }
        next();
    });
}

/**
 * Express middleware — requires staff (global_mod or admin)
 */
async function requireStaff(req, res, next) {
    await requireAuth(req, res, () => {
        if (!['global_mod', 'admin'].includes(req.user.role)) {
            return res.status(403).json({ error: 'Staff access required' });
        }
        next();
    });
}

/**
 * Express middleware — requires streamer or above role
 */
async function requireStreamer(req, res, next) {
    await requireAuth(req, res, () => {
        if (!['streamer', 'global_mod', 'admin'].includes(req.user.role)) {
            return res.status(403).json({ error: 'Streamer access required' });
        }
        next();
    });
}

/**
 * Extract JWT from Authorization header or cookie
 */
function extractToken(req) {
    const authHeader = req.headers.authorization;
    if (authHeader && authHeader.startsWith('Bearer ')) {
        return authHeader.slice(7);
    }

    // The Network session cookie. (Live's legacy 'token' cookie is no longer read: compatibility register C-05.)
    if (req.cookies) {
        if (req.cookies.ov_token) return req.cookies.ov_token;
    }

    // Raw Node/WebSocket upgrade requests do not go through cookie-parser,
    // so parse the Cookie header directly as a fallback.
    const cookieHeader = req.headers?.cookie;
    if (cookieHeader && typeof cookieHeader === 'string') {
        const parsed = {};
        for (const part of cookieHeader.split(';')) {
            const idx = part.indexOf('=');
            if (idx === -1) continue;
            const key = part.slice(0, idx).trim();
            const value = part.slice(idx + 1).trim();
            if (!key) continue;
            parsed[key] = decodeURIComponent(value);
        }
        if (parsed.ov_token) return parsed.ov_token;
    }

    return null;
}

/**
 * Extract JWT from query parameter (WebSocket upgrade requests)
 */
function extractWsToken(req) {
    // Prefer explicit ?token= query param — clients (e.g. broadcast signaling)
    // put the freshest localStorage token in the URL, which may be newer than
    // a stale httpOnly cookie from an earlier session.
    try {
        const url = new URL(req.url || '/', 'http://localhost');
        const queryToken = url.searchParams.get('token');
        if (queryToken && queryToken !== 'null' && queryToken !== 'undefined') return queryToken;
    } catch { /* fall through */ }

    // Fall back to cookie / Authorization header
    const direct = extractToken(req);
    if (direct) return direct;

    // Legacy: req.query fallback for non-URL parse environments
    return (req.query && req.query.token) || null;
}

/**
 * Authenticate a WebSocket connection (returns user or null)
 * Supports both openvibe.network JWT and API tokens (hbt_xxx)
 */
async function authenticateWs(token) {
    if (!token) return null;
    // Try API token first
    const apiUser = await authenticateApiToken(token);
    if (apiUser) {
        // Attach scopes for chat server to check
        apiUser._authSource = 'api_token';
        return apiUser;
    }
    const result = await verifyTokenWithReason(token);
    if (!result.ok) {
        console.warn(`[Auth] WS JWT verify failed: ${result.reason} \u2014 ${result.message || ''}`);
        return null;
    }
    const user = await resolveNetworkUser(result.decoded);
    if (!user) {
        console.warn(`[Auth] WS resolveNetworkUser failed for sub=${result.decoded.sub} username=${result.decoded.username}`);
    }
    return user;
}

/**
 * A socket write (publishing a picture) by a user from authenticateWs: a person's sign-in may, an hbt_ API token only
 * with the scope of that area, as apiTokenAllows asks of a REST write. Without this an old control-only token, or a
 * chat bot's `chat, read` token, could take over its owner's live picture.
 */
function wsTokenAllows(user, scope) {
    if (!user || user._authSource !== 'api_token') return true;
    return Array.isArray(user.scopes) && user.scopes.includes(scope);
}

/**
 * Reload the openvibe.network public key (e.g., after key rotation)
 */
function reloadNetworkKey() {
    loadNetworkPublicKey();
}

module.exports = {
    apiTokenAllows,
    wsTokenAllows,
    verifyToken,
    verifyTokenWithReason,
    getNetworkIssuer,
    // The Network's keys also verify service tokens (server/net/service-guard.js).
    networkVerifyOptions: () => networkKeys.verifyOptions,
    networkKeysLoaded: () => networkKeys.loaded(),
    startNetworkKeys,
    requireAuth,
    optionalAuth,
    optionalAuthReadOnly,
    verifiedNetworkToken,
    requireAdmin,
    requireStaff,
    requireStreamer,
    extractToken,
    extractWsToken,
    authenticateWs,
    authenticateApiToken,
    authenticateApiTokenReadOnly,
    reloadNetworkKey,
    resolveNetworkUser,
    resolveNetworkUserReadOnly,
};
