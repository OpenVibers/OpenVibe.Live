/**
 * OpenVibe.Live — Auth Routes
 * All authentication is via OpenVibe.Tools OAuth2 SSO.
 * No local login/register — users sign in at openvibe.network.
 *
 * The OAuth half is openvibe-sdk/sso's (createSsoClient): the authorize URL, the PKCE S256 pair, the code, refresh and
 * FedCM grants and GET /api/auth/health. The state is compared with the flow cookie in constant time.
 *
 * GET  /api/auth/sso/login    — Redirect to openvibe.network OAuth (?silent=1, ?prompt=select_account|login, ?login_hint, ?next)
 * GET  /api/auth/callback     — OAuth callback (exchanges the code with the PKCE verifier)
 * GET  /api/auth/health       — Does the Network accept this OAuth client? 503 only when it refuses it
 * GET  /api/auth/me           — Current user
 * PUT  /api/auth/profile      — Update profile
 * POST /api/auth/avatar       — Upload avatar
 * GET  /api/auth/stream-key
 * POST /api/auth/stream-key/regenerate
 * GET  /api/auth/user/:username
 * GET  /api/auth/sso/status
 */
const crypto = require('crypto');
const express = require('express');
const { v4: uuidv4 } = require('uuid');
const multer = require('multer');
const fs = require('fs');
const db = require('../db/database');
const { createSsoClient, failurePage, withParam } = require('openvibe-sdk/sso');
const { requireAuth, optionalAuth } = require('./auth');
const permissions = require('./permissions');
const config = require('../config');
const { turnEntries } = require('../net/turn');

const router = express.Router();

function cleanOptionalString(value) {
    if (value === undefined || value === null) return undefined;
    return String(value).trim();
}

/** Strip HTML tags from a string */
function stripHtml(str) {
    return str.replace(/<[^>]*>/g, '');
}

function isAllowedAvatarUrl(value) {
    if (!value) return true;
    if (value.startsWith('/data/avatars/')) return true;
    try {
        const url = new URL(value);
        return url.protocol === 'http:' || url.protocol === 'https:';
    } catch {
        return false;
    }
}

// ── Avatar Upload Config ─────────────────────────────────────
const avatarDir = require('../paths').data('avatars');
if (!fs.existsSync(avatarDir)) fs.mkdirSync(avatarDir, { recursive: true });

const MIME_TO_EXT = { 'image/png': '.png', 'image/jpeg': '.jpg', 'image/gif': '.gif', 'image/webp': '.webp', 'image/avif': '.avif' };
const avatarStorage = multer.diskStorage({
    destination: (req, file, cb) => cb(null, avatarDir),
    filename: (req, file, cb) => {
        const ext = MIME_TO_EXT[file.mimetype] || '.png';
        cb(null, `avatar-${req.user.id}-${Date.now()}${ext}`);
    },
});
const avatarUpload = multer({
    storage: avatarStorage,
    limits: { fileSize: 20 * 1024 * 1024 }, // 20MB
    fileFilter: (req, file, cb) => {
        const allowed = ['image/png', 'image/gif', 'image/webp', 'image/jpeg', 'image/avif'];
        cb(null, allowed.includes(file.mimetype));
    },
});

// ── Register (disabled — use openvibe.network) ─────────────────────
router.post('/register', (_req, res) => {
    res.status(410).json({ error: 'Local registration is no longer available. Please sign in with OpenVibe.' });
});

// ── Login (disabled — use openvibe.network) ────────────────────────
router.post('/login', (_req, res) => {
    res.status(410).json({ error: 'Local login is no longer available. Please sign in with OpenVibe.' });
});

// ── Get Current User ─────────────────────────────────────────
router.get('/me', requireAuth, async (req, res) => {
    res.json({
        user: await sanitizeUser(req.user),
        capabilities: await permissions.getCapabilities(req.user),
    });
});

// ── Update Profile ───────────────────────────────────────────
router.put('/profile', requireAuth, async (req, res) => {
    try {
        // N-1 sends its unchanged capitalization with bio edits; never give it a local write.
        if (req.body.username !== undefined || (req.body.display_name !== undefined
            && req.body.display_name !== (req.user.display_name || req.user.username))) {
            return res.status(409).json({ code: 'identity.network_required', error: 'Change your username or capitalization on OpenVibe.Network.' });
        }
        let bio = cleanOptionalString(req.body.bio);
        const avatar_url = cleanOptionalString(req.body.avatar_url);
        const profile_color = cleanOptionalString(req.body.profile_color);
        const updates = [];
        const params = [];

        // Strip HTML tags from free-text fields
        if (bio !== undefined) bio = stripHtml(bio);
        if (bio !== undefined && bio.length > 500) {
            return res.status(400).json({ error: 'Bio must be 500 characters or fewer' });
        }
        if (profile_color !== undefined && profile_color !== '' && !/^#[0-9a-fA-F]{6}$/.test(profile_color)) {
            return res.status(400).json({ error: 'Profile color must be a 6-digit hex color' });
        }
        if (bio !== undefined) { updates.push('bio = ?'); params.push(bio); }
        // avatar_url is intentionally NOT settable here — avatars change only via the
        // /api/auth/avatar image upload (from /settings), which validates the file.
        // email is the OpenVibe account's (openvibe.network/my): Live keeps no copy and ignores one sent here (WS-B task 2).
        if (profile_color !== undefined) { updates.push('profile_color = ?'); params.push(profile_color); }

        if (updates.length === 0) {
            return res.status(400).json({ error: 'No fields to update' });
        }

        updates.push('updated_at = ov_now()');
        params.push(req.user.id);

        await db.run(`UPDATE users SET ${updates.join(', ')} WHERE id = ?`, params);
        const updated = await db.getUserById(req.user.id);
        res.json({ user: await sanitizeUser(updated) });
    } catch (err) {
        console.error('[Auth] Profile update error:', err.message);
        res.status(500).json({ error: 'Profile update failed' });
    }
});

// ── Change Password (disabled — managed on openvibe.network) ──────
router.post('/change-password', (_req, res) => {
    res.status(410).json({ error: 'Password management has moved to openvibe.network.' });
});

// ── Get Stream Key ───────────────────────────────────────────
router.get('/stream-key', requireAuth, (req, res) => {
    res.json({ stream_key: req.user.stream_key });
});

// ── Regenerate Stream Key ────────────────────────────────────
router.post('/stream-key/regenerate', requireAuth, async (req, res) => {
    const newKey = uuidv4().replace(/-/g, '');
    await db.run('UPDATE users SET stream_key = ? WHERE id = ?', [newKey, req.user.id]);
    // An OBS on the old key through OpenRestream's door is closed there (server/streaming/rtmp-door.js).
    require('../streaming/rtmp-door').soon((door) => door.renewed({ userId: req.user.id }));
    res.json({ stream_key: newKey });
});

// ── Get User Profile (public) ────────────────────────────────
router.get('/user/:username', async (req, res) => {
    const user = await db.getUserByUsername(req.params.username);
    if (!user) {
        return res.status(404).json({ error: 'User not found' });
    }
    res.json({ user: await sanitizeUser(user, true) });
});

// ── Upload Avatar ────────────────────────────────────────────
router.post('/avatar', requireAuth, avatarUpload.single('avatar'), async (req, res) => {
    try {
        if (!req.file) return res.status(400).json({ error: 'No image file uploaded' });

        // Validate it's a REAL, decodable image of an allowed type (not just a
        // trusted mimetype / renamed file).
        try {
            const sharp = require('sharp');
            const meta = await sharp(req.file.path, { failOn: 'error' }).metadata();
            const okFormats = ['png', 'jpeg', 'gif', 'webp', 'avif'];
            if (!meta || !okFormats.includes(meta.format) || !meta.width || !meta.height) {
                try { fs.unlinkSync(req.file.path); } catch { /* */ }
                return res.status(400).json({ error: 'That file is not a valid image.' });
            }
        } catch (imgErr) {
            try { fs.unlinkSync(req.file.path); } catch { /* */ }
            return res.status(400).json({ error: 'That file is not a valid or is a corrupt image.' });
        }

        // Keep the uploaded bytes in Media while Network adopts them into the person's avatar store.
        const media = require('../media-client');
        const imageBuffer = fs.readFileSync(req.file.path);
        try { fs.unlinkSync(req.file.path); } catch { /* */ }
        const staged = await media.uploadFile({ buffer: imageBuffer, filename: 'avatar-upload', contentType: req.file.mimetype || 'application/octet-stream' },
            { user_id: req.user.id }, { actingUser: req.user.id });
        if (!staged || !staged.key || !staged.url) throw new Error('Media did not return the uploaded picture address');
        // The picture's full openvibe.media address: Media answers a path (/f/<key>), which Live serves through its own
        // proxy, but the Network takes openvibe.media addresses only (11-17: every picture chosen here was refused, and
        // the person kept their initial everywhere else: "Why can't I change my photo … Just shows a M").
        const avatarUrl = media.publicUrl(staged.url);
        await db.updateUserAvatar(req.user.id, avatarUrl, null);

        // The Network copies the picture into the person's own avatar object (the paste stays as the source, and
        // can be cleaned up without breaking the avatar); Live then keeps that object's address.
        let view = await db.getUserById(req.user.id);
        try {
            const synced = await require('../utils/notify').syncAvatarChange(view);
            if (synced && synced.avatar_url && synced.avatar_url !== view.avatar_url) {
                await db.updateUserAvatar(req.user.id, synced.avatar_url, null);
                view = await db.getUserById(req.user.id);
                await media.deleteFile(staged.key, { actingUser: req.user.id }).catch(() => {});
            }
        } catch { /* the Network copies it on the next report; the paste still works until then */ }
        res.json({ user: await sanitizeUser(view), avatar_url: view.avatar_url || avatarUrl });
    } catch (err) {
        if (req.file) try { fs.unlinkSync(req.file.path); } catch { }
        console.error('[Auth] Avatar upload error:', err.message);
        res.status(500).json({ error: 'Avatar upload failed' });
    }
});

// The user's avatar history: native Media avatar objects, plus old avatar-tagged Community pastes.
router.get('/avatar/history', requireAuth, async (req, res) => {
    try {
        const me = await db.getUserById(req.user.id);
        const activePasteId = me?.avatar_paste_id || null;
        const media = require('../media-client');
        const legacyRows = (await require('../media-proxy/lookups').avatarPastes(me)).map(r => {
            const url = media.publicUrl(r.screenshot_url);
            return {
                slug: r.slug,
                title: r.title,
                created_at: r.created_at,
                url,
                active: (activePasteId != null && r.id === activePasteId) || (!!url && url === me.avatar_url),
            };
        }).filter(r => r.url);
        let nativeRows = [];
        try {
            const subject = me.subject_id || await require('../pastes-client').subjectForLiveUser(me.id);
            if (subject) {
                const listed = await media.listObjects({ kind: 'avatar', owner: subject, limit: 60 }, { actingUser: me.id });
                nativeRows = (listed.objects || []).map(o => ({ id: o.id, slug: o.id, title: o.metadata?.title || 'Profile picture',
                    created_at: o.created_at, url: o.public_url || `${media.MEDIA_PUBLIC_URL}/o/${encodeURIComponent(o.id)}`,
                    active: !!(me.avatar_url && (o.public_url === me.avatar_url || `${media.MEDIA_PUBLIC_URL}/o/${o.id}` === me.avatar_url)), store: 'media' }));
            }
        } catch { /* old Community history remains usable while Media is unavailable */ }
        const rows = [...nativeRows, ...legacyRows].sort((a, b) => String(b.created_at || '').localeCompare(String(a.created_at || ''))).slice(0, 60);
        res.json({ avatars: rows });
    } catch (err) {
        console.error('[Auth] Avatar history error:', err.message);
        res.status(500).json({ error: 'Failed to load avatar history' });
    }
});

router.post('/avatar/object/:id', requireAuth, async (req, res) => {
    try {
        const me = await db.getUserById(req.user.id);
        const subject = me?.subject_id || await require('../pastes-client').subjectForLiveUser(me.id);
        if (!subject) return res.status(404).json({ error: 'Picture not found' });
        const media = require('../media-client');
        const object = await media.getObject(req.params.id, { actingUser: me.id });
        if (!object || object.kind !== 'avatar' || !object.owner || object.owner.subject !== subject) return res.status(404).json({ error: 'Picture not found' });
        const sourceUrl = object.public_url || `${media.MEDIA_PUBLIC_URL}/o/${encodeURIComponent(object.id)}`;
        await db.updateUserAvatar(me.id, sourceUrl, null);
        let view = await db.getUserById(me.id);
        const synced = await require('../utils/notify').syncAvatarChange(view).catch(() => null);
        if (synced?.avatar_url) {
            await db.updateUserAvatar(me.id, synced.avatar_url, null);
            view = await db.getUserById(me.id);
        }
        res.json({ success: true, user: await sanitizeUser(view), avatar_url: view.avatar_url || sourceUrl });
    } catch (err) {
        console.error('[Auth] Avatar restore error:', err.message);
        res.status(500).json({ error: 'Failed to restore avatar' });
    }
});

// ═══════════════════════════════════════════════════════════════
// OpenVibe.Tools OAuth2 SSO Integration
// ═══════════════════════════════════════════════════════════════


const OV_CLIENT_ID = process.env.OV_OAUTH_CLIENT_ID || 'live';
const OV_CLIENT_SECRET = process.env.OV_OAUTH_CLIENT_SECRET || '';

function getNetworkBase() {
    return config.openvibeToolsUrl || config.baseUrl || 'https://openvibe.network';
}

function getNetworkTokenBase() {
    return config.openvibeToolsInternalUrl || getNetworkBase();
}

function getNetworkRedirectUri() {
    return `${config.baseUrl.toLowerCase()}/api/auth/callback`;
}

const VERIFIER_COOKIE = 'ov_oauth_verifier';

/** Compare two strings in constant time (the state and verifier must match the browser that started the flow). */
function sameString(a, b) {
    const x = Buffer.from(String(a || ''));
    const y = Buffer.from(String(b || ''));
    return x.length === y.length && x.length > 0 && crypto.timingSafeEqual(x, y);
}

let ssoClient = null;
let ssoClientKey = null;
/**
 * openvibe-sdk/sso with this site's OAuth client. The registry can change the Network URLs while the process runs
 * (config.refreshRegistry), so the client is rebuilt when the URLs it was built with change.
 */
function getSsoClient() {
    const key = [config.baseUrl, getNetworkBase(), getNetworkTokenBase(), OV_CLIENT_ID].join('\n');
    if (!ssoClient || ssoClientKey !== key) {
        ssoClient = createSsoClient({
            site: 'live',
            siteName: 'OpenVibe.Live',
            baseUrl: config.baseUrl,
            clientId: OV_CLIENT_ID,
            clientSecret: OV_CLIENT_SECRET,
            redirectUri: getNetworkRedirectUri(),
            scope: 'profile theme',
            networkUrl: getNetworkBase(),
            networkInternalUrl: getNetworkTokenBase(),
            secureCookies: config.baseUrl.startsWith('https'),
            fetch: globalThis.fetch,
            log: console,
        });
        ssoClientKey = key;
    }
    return ssoClient;
}

/** Clear the short-lived cookies of a sign-in flow (the verifier only ever lived on the callback path). */
function clearFlowCookies(res) {
    res.clearCookie('oauth_state');
    res.clearCookie(VERIFIER_COOKIE, { path: '/api/auth' });
    res.clearCookie('oauth_next');
}

/**
 * Where a sign-in/sign-out may send the browser afterwards: a path on this site, or an
 * https URL on the OpenVibe network — openvibe.network's "sign in everywhere" chain hops
 * through /api/auth/sso/login?silent=1&next=https://openvibe.network/sso/fanout?… and must
 * be handed back. Anything else falls back to the home page.
 */
const { safeNext } = require('./safe-next');
const HINT_COOKIE = { httpOnly: false, path: '/', maxAge: 365 * 24 * 60 * 60 * 1000, sameSite: 'Lax' };
// The sign-in and sign-out pages write `next` (a path the visitor's link chose) into an inline <script> and a link.
// JSON.stringify leaves "</script>" and "<!--" as they are, and the CSP allows inline script, so
// ?next=/x</script><script>… ran the link's own script on this site (after the sign-in page had put the token in
// localStorage). The account's own name goes in the same script. In the script every "<" is \u003c and U+2028/U+2029
// are escaped; in the link, HTML is escaped.
const inScript = (v) => JSON.stringify(v).replace(/</g, '\\u003c').replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029');
const inAttr = (v) => String(v).replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

// ── Initiate OAuth Login (redirect to openvibe.network) ───────────
router.get('/sso/login', async (req, res) => {
    const isSecure = config.baseUrl.startsWith('https');
    const flow = { httpOnly: true, maxAge: 5 * 60 * 1000, sameSite: 'Lax', secure: isSecure };
    // Where to go afterwards (the fanout chain, or the page that asked to sign in).
    const next = safeNext(req.query.next);
    // Already signed in here (a link hand-off from another OpenVibe site, or a stale hint): no
    // round trip to the network — straight to the page.
    if (req.query.silent) {
        try {
            const have = req.cookies?.token || req.cookies?.ov_token;
            if (have && await require('./auth').verifyToken(have)) {
                clearFlowCookies(res);
                return res.redirect(next);
            }
        } catch { /* fall through to the network */ }
    }

    // ?silent=1: continue as the account openvibe.network already knows (no chooser); if the
    // network has no session either, it bounces back with error=login_required and we stay quiet.
    // "Switch account" (the chooser) and "use another account" (the sign-in form); login_hint names the account to
    // continue as when this browser has it (Network docs/sign-in.md). openvibe-sdk/sso drops anything else.
    const started = getSsoClient().authorizeUrl({
        silent: !!req.query.silent,
        prompt: String(req.query.prompt || ''),
        loginHint: String(req.query.login_hint || ''),
    });
    res.cookie('oauth_state', started.state, flow);
    res.cookie(VERIFIER_COOKIE, started.verifier, { ...flow, path: '/api/auth' });
    if (next !== '/') res.cookie('oauth_next', next, flow);
    else res.clearCookie('oauth_next');
    res.redirect(started.url);
});

/**
 * Turn a successful openvibe.network token response into this site's session: find or create
 * the local account linked to that network user, set the cookies, return what the page needs.
 * Shared by the OAuth callback and the FedCM sign-in. Throws { status, message } on bad input.
 */
async function establishNetworkSession(req, res, tokenData) {
    const ssoUser = tokenData.user;
    if (!ssoUser) {
        throw Object.assign(new Error('No user data in token response'), { status: 400 });
    }

    if (!tokenData.access_token) throw Object.assign(new Error('No access token in response'), { status: 500 });
    const localUser = await require('./auth').resolveNetworkUser({ ...ssoUser, sub: ssoUser.id });
    if (!localUser) throw Object.assign(new Error('Unable to confirm the linked account. Contact support.'), { status: 409 });

    // Register this account under the user's openvibe.network Linked Services.
    try { require('../utils/notify').reportLinkedAccount(localUser); } catch { /* */ }

    // Use the openvibe.network token directly (no more local tokens)
    const openvibeToolsToken = tokenData.access_token;
    const openvibeRefreshToken = tokenData.refresh_token;
    const isSecure = (process.env.BASE_URL || '').startsWith('https');

    // The session cookie, readable by JS for API calls and by the shared navbar/notification libs. (Live's old
    // `token` cookie, the same token under another name, is no longer set: compatibility register C-05.)
    res.cookie('ov_token', openvibeToolsToken, { httpOnly: false, path: '/', maxAge: 7 * 24 * 60 * 60 * 1000, sameSite: 'Lax', secure: isSecure });
    // Long-lived hint (outlives the token): this browser has signed in here, so a later visit
    // with no session may try one silent sign-in through the network.
    res.cookie('ov_sso_hint', 'account', { ...HINT_COOKIE, secure: isSecure });

    // Store refresh token in httpOnly cookie (not readable by JS — server handles refresh)
    if (openvibeRefreshToken) {
        res.cookie('ov_refresh', openvibeRefreshToken, { httpOnly: true, maxAge: 30 * 24 * 60 * 60 * 1000, sameSite: 'Lax', secure: isSecure, path: '/api/auth' });
    }

    // Return HTML that stores token in localStorage and redirects
    return { localUser, openvibeToolsToken, openvibeRefreshToken };
}

// ── FedCM sign-in ────────────────────────────────────────────
// The browser obtained an assertion from openvibe.network for this origin (shared sso-client.js);
// exchange it server-to-server for the usual token pair and open the same session the OAuth
// callback would. Same-origin JSON POST only.
router.post('/fedcm', express.json({ limit: '8kb' }), async (req, res) => {
    try {
        if (!/application\/json/.test(String(req.headers['content-type'] || ''))) return res.status(400).json({ error: 'JSON only' });
        const { token, nonce } = req.body || {};
        if (!token || typeof token !== 'string') return res.status(400).json({ error: 'Missing token' });
        let claims = null;
        try { claims = JSON.parse(Buffer.from(String(token).split('.')[1] || '', 'base64url').toString('utf8')); } catch { /* */ }
        if (!claims || (nonce && claims.nonce !== nonce)) return res.status(400).json({ error: 'Assertion does not match this request' });
        let tokenData;
        try {
            tokenData = await getSsoClient().tokenGrant({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion: token });
        } catch (err) {
            if (err.status && err.status < 500) {
                return res.status(401).json({ error: err.error || 'invalid_grant', error_description: err.error_description || null });
            }
            throw err;
        }
        if (!tokenData.access_token) throw Object.assign(new Error('No access token in response'), { status: 401 });
        const { localUser } = await establishNetworkSession(req, res, tokenData);
        res.set('Cache-Control', 'no-store');
        res.json({ ok: true, user: { id: localUser.id, username: localUser.username, display_name: localUser.display_name || localUser.username, avatar_url: localUser.avatar_url || null } });
    } catch (err) {
        console.error('[Auth/FedCM] sign-in failed:', err.message);
        res.status(err.status || 500).json({ error: err.message || 'FedCM sign-in failed' });
    }
});

// ── OAuth Callback (exchange code for token) ─────────────────
router.get('/callback', async (req, res) => {
    try {
        const { code, state } = req.query;
        const next = safeNext(req.cookies?.oauth_next);
        res.clearCookie('oauth_next');
        if (!code && req.query.error) {
            // Silent sign-in found no network session — go on quietly as a guest.
            clearFlowCookies(res);
            return res.redirect(withParam(next, 'sso', 'none'));
        }
        if (!code) return res.status(400).send('Missing authorization code');

        // Validate CSRF state and the PKCE verifier
        // The state cookie is required, not just compared when present. Skipping the check when the
        // cookie was missing let a crafted link sign a visitor into someone else's account (login CSRF).
        // Only /sso/login starts this flow, and it always sets both cookies; the comparison is constant time.
        const savedState = req.cookies?.oauth_state;
        const verifier = req.cookies?.[VERIFIER_COOKIE];
        if (!savedState || !state || !verifier || !sameString(state, savedState)) {
            clearFlowCookies(res);
            return res.status(403).type('html').send('<!doctype html><meta charset="utf-8"><title>Sign-in expired</title>'
                + '<body style="font-family:system-ui;background:#0f0f14;color:#eee;display:grid;place-items:center;min-height:100vh;margin:0">'
                + '<div style="text-align:center"><h1 style="font-size:1.3rem">That sign-in link expired</h1>'
                + '<p>Sign-in links only work in the browser that started them, for a few minutes.</p>'
                + '<p><a style="color:#c4a1ff" href="/api/auth/sso/login">Sign in again</a> · <a style="color:#c4a1ff" href="/">Home</a></p></div>');
        }
        res.clearCookie('oauth_state');
        res.clearCookie(VERIFIER_COOKIE, { path: '/api/auth' });

        // Exchange code for tokens (openvibe-sdk/sso adds the client credentials and posts the verifier).
        let tokenData;
        try {
            tokenData = await getSsoClient().tokenGrant({
                grant_type: 'authorization_code',
                redirect_uri: getNetworkRedirectUri(),
                code: String(code),
                code_verifier: verifier,
            });
        } catch (err) {
            if (err.status === 401 || err.error === 'invalid_client' || err.error === 'unauthorized_client') {
                console.error(`[Auth/SSO] the Network refuses this site's OAuth client (${err.error || err.status}): check OV_OAUTH_CLIENT_ID / OV_OAUTH_CLIENT_SECRET`);
                return res.status(500).type('html').send(failurePage({
                    siteName: 'OpenVibe.Live',
                    title: 'Sign-in isn\'t working on OpenVibe.Live right now',
                    text: 'This is a problem on our side, not with your account, and it has been logged. Please try again a little later.',
                    retryHref: `/api/auth/sso/login${next !== '/' ? `?next=${encodeURIComponent(next)}` : ''}`,
                    backHref: next || '/',
                }));
            }
            console.error('[Auth/SSO] Token exchange failed:', err.error_description || err.error || err.message);
            if (err.status && err.status < 500) return res.status(400).send(`OAuth error: ${err.error_description || err.error}`);
            return res.status(500).send('OAuth login failed. Please try again.');
        }

        const { localUser, openvibeToolsToken, openvibeRefreshToken } = await establishNetworkSession(req, res, tokenData);

        const userJson = inScript({ id: localUser.id, username: localUser.username, display_name: localUser.display_name || localUser.username, avatar_url: localUser.avatar_url || null });
        res.send(`<!DOCTYPE html>
<html><head><title>Logging in...</title></head>
<body>
<script>
    localStorage.setItem('token', ${JSON.stringify(openvibeToolsToken)});
    localStorage.setItem('ov_token', ${JSON.stringify(openvibeToolsToken)});
    // Seed account-switcher state so shared libs stay in sync
    try {
        var u = ${userJson};
        var acct = { id: u.id, username: u.username, display_name: u.display_name, avatar_url: u.avatar_url, is_anon: false, token: ${JSON.stringify(openvibeToolsToken)}, added_at: Date.now() };
        localStorage.setItem('openvibe_accounts', JSON.stringify([acct]));
        localStorage.setItem('openvibe_active_account', String(u.id));
        localStorage.setItem('ov_sso_hint', 'account');
    } catch(e) {}
    window.location.replace(${inScript(String(next))});
</script>
<noscript><a href="${inAttr(next)}">Click here to continue</a></noscript>
</body></html>`);
    } catch (err) {
        console.error('[Auth/SSO] Callback error:', err);
        res.status(500).send('OAuth login failed. Please try again.');
    }
});

// ── Health: does the Network accept this site's OAuth client? ───────────────
// 503 only when the Network refuses it (invalid_client); an unreachable Network is 'unknown', not a failure of the
// site's credentials. Cached 10 minutes by the SDK. Exposed at /api/auth/health for this site's API and at
// /auth/health for the network-wide sign-in canary (OpenVibe.Host docs/auth-health.md).
async function healthHandler(_req, res) {
    const client = await getSsoClient().checkClient();
    res.set('Cache-Control', 'no-store');
    return res.status(client === 'invalid' ? 503 : 200).json({ ok: client !== 'invalid', client });
}
router.get('/health', healthHandler);

// ── Token Refresh (server-to-server using httpOnly refresh cookie) ──
router.post('/refresh', async (req, res) => {
    const refreshToken = req.cookies?.ov_refresh;
    if (!refreshToken) {
        // No session at all (a guest): nothing to refresh, which is not an error. Every guest page view
        // asks this (public/js/app.js tryRefreshToken), and a 401 put a red console line on each one
        // (browser check, OpenVibe.Host). A refresh cookie that is present but rejected still gets 401.
        return res.json({ access_token: null, user: null });
    }
    try {
        const tokenData = await getSsoClient().tokenGrant({ grant_type: 'refresh_token', refresh_token: refreshToken });

        if (!tokenData.access_token) {
            // Refresh failed — clear stale cookies
            res.clearCookie('ov_refresh', { path: '/api/auth' });
            return res.status(401).json({ error: 'Refresh failed' });
        }

        const isSecure = (process.env.BASE_URL || '').startsWith('https');
        res.cookie('ov_token', tokenData.access_token, { httpOnly: false, path: '/', maxAge: 7 * 24 * 60 * 60 * 1000, sameSite: 'Lax', secure: isSecure });
        if (tokenData.refresh_token) {
            res.cookie('ov_refresh', tokenData.refresh_token, { httpOnly: true, maxAge: 30 * 24 * 60 * 60 * 1000, sameSite: 'Lax', secure: isSecure, path: '/api/auth' });
        }
        res.json({ access_token: tokenData.access_token, expires_in: tokenData.expires_in || 86400 });
    } catch (err) {
        if (err.status && err.status < 500) {
            // The Network rejected the refresh token — clear the stale cookie, as before.
            res.clearCookie('ov_refresh', { path: '/api/auth' });
            return res.status(401).json({ error: err.error_description || 'Refresh failed' });
        }
        console.error('[Auth] Refresh error:', err.message);
        res.status(500).json({ error: 'Token refresh failed' });
    }
});

// ── Logout (clear all auth cookies) ──────────────────────────
function clearSessionCookies(res) {
    const isSecure = (process.env.BASE_URL || '').startsWith('https');
    res.clearCookie('token', { sameSite: 'Lax', secure: isSecure });   // a leftover legacy cookie (no longer set, C-05)
    res.clearCookie('ov_token', { sameSite: 'Lax', secure: isSecure });
    res.clearCookie('ov_refresh', { path: '/api/auth', sameSite: 'Lax', secure: isSecure });
    res.cookie('ov_sso_hint', 'guest', { ...HINT_COOKIE, secure: isSecure });
}

router.post('/logout', (req, res) => {
    clearSessionCookies(res);
    res.json({ ok: true });
});

// Sign-out-everywhere chain from openvibe.network: clear this site's cookies and hand the
// browser back. The page-side localStorage copy is cleared by the tiny page below. The page also forgets the small
// player's video in this tab (sessionStorage 'ov-mini', Shared's mini.js; plan 216): a video carried here from another
// OpenVibe site, or kept here for Back, never outlasts the sign-out, even when no page of this site loads before the
// next sign-in. Its own try: a refused localStorage does not keep it. Chat's copies of the rooms (chat.js
// 'ovchat:v1:*', a moderator's held lines among them) go as they do on Live's own sign-out (app.js logout()). The session mark is new every time, so this site's other
// open windows hear of every sign-out (app.js _signalLiveSessionChange).
router.get('/logout', (req, res) => {
    clearSessionCookies(res);
    const next = safeNext(req.query.next);
    res.set('Cache-Control', 'no-store');
    res.type('html').send(`<!DOCTYPE html><html><head><meta charset="utf-8"><title>Signing out…</title></head><body><script>
try { ['token','ov_token','openvibe_accounts','openvibe_active_account','openvibe_anon_token'].forEach(function(k){ localStorage.removeItem(k); }); localStorage.setItem('ov_sso_hint','guest'); localStorage.setItem('ov_live_session_epoch', Date.now() + '-' + Math.random()); } catch (e) {}
try { sessionStorage.removeItem('ov-mini'); } catch (e) {}
try { for (var i = localStorage.length - 1; i >= 0; i--) { var k = localStorage.key(i); if (k && k.indexOf('ovchat:v1:') === 0) localStorage.removeItem(k); } } catch (e) {}
location.replace(${inScript(String(next))});
</script><noscript><a href="${inAttr(next)}">Continue</a></noscript></body></html>`);
});

// ── SSO Status (for client-side detection) ───────────────────
router.get('/sso/status', (req, res) => {
    res.json({
        enabled: !!OV_CLIENT_SECRET,
        provider: 'openvibe.network',
        loginUrl: `${getNetworkBase()}/oauth/authorize`,
    });
});

router.use((err, req, res, next) => {
    if (err.code === 'LIMIT_FILE_SIZE') {
        return res.status(400).json({ error: 'File too large (max 512KB)' });
    }
    res.status(500).json({ error: 'Upload failed' });
});

// ── Helper ───────────────────────────────────────────────────
async function sanitizeUser(user, publicOnly = false) {
    const safe = {
        id: user.id,
        username: user.username,
        display_name: user.display_name,
        avatar_url: user.avatar_url,
        bio: user.bio,
        role: user.role,
        profile_color: user.profile_color,
        created_at: user.created_at,
        capabilities: await permissions.getCapabilities(user),
    };
    if (!publicOnly) {
        // No email: the OpenVibe account keeps it (openvibe.network/my) and Live does not read users.email (WS-B
        // task 2). The Vibes balance comes from /api/funds/balance (OpenVibe.Billing); Live's old column is never shown.
        // Kept as null for one release: the previous release's pages expect the field in /api/auth/me (test/n-1.test.js).
        // OpenCoins come from /api/coins/balance (the Network wallet); the frozen column is never read. Goes with the column.
        safe.openvibe_coins_balance = null;
        safe.stream_key = user.stream_key;
    }
    return safe;
}

// ── User Preferences (server-side chat settings sync) ────────────────────────
router.get('/preferences', requireAuth, async (req, res) => {
    try {
        const prefs = await db.getUserPreferences(req.user.id);
        res.json({ chatSettings: prefs });
    } catch (e) {
        console.error('[Auth] Error loading preferences:', e.message);
        res.status(500).json({ error: 'Failed to load preferences' });
    }
});

router.put('/preferences', requireAuth, async (req, res) => {
    try {
        const { chatSettings } = req.body;
        if (!chatSettings || typeof chatSettings !== 'object') {
            return res.status(400).json({ error: 'chatSettings must be an object' });
        }
        // Sanity check: limit size to prevent abuse
        const json = JSON.stringify(chatSettings);
        if (json.length > 16384) {
            return res.status(400).json({ error: 'Settings too large' });
        }
        await db.saveUserPreferences(req.user.id, chatSettings);
        res.json({ ok: true });
    } catch (e) {
        console.error('[Auth] Error saving preferences:', e.message);
        res.status(500).json({ error: 'Failed to save preferences' });
    }
});

// ── API Tokens (Bot / Integration) ───────────────────────────────────────────
const TOKEN_SCOPE_DEFINITIONS = Object.freeze([
    {
        id: 'chat',
        label: 'chat',
        title: 'Chat bot access',
        description: 'Send and receive authenticated chat messages via WebSocket and related chat APIs.',
    },
    {
        id: 'read',
        label: 'read',
        title: 'Read access',
        description: 'Read streams, VODs, user info, and other non-mutating integration surfaces.',
    },
    {
        id: 'stream',
        label: 'stream',
        title: 'Stream control',
        description: 'Start or stop streams and update stream state or metadata.',
    },
]);

const TOKEN_PRESET_DEFINITIONS = Object.freeze([
    {
        id: 'chat-bot',
        label: 'Chat Bot',
        description: 'Recommended for bots that read chat and post messages back into chat.',
        suggested_label: 'Chat Bot',
        scopes: ['chat', 'read'],
    },
    {
        id: 'stream-controller',
        label: 'Stream Controller',
        description: 'Recommended for integrations that control live state and stream metadata.',
        suggested_label: 'Stream Controller',
        scopes: ['read', 'stream'],
    },
]);

// Scopes that are no longer offered for new tokens. An older token that holds one keeps working: no route checks these,
// so (by apiTokenAllows) they let it read (GET/HEAD) like any scope and write nothing.
const BOT_API_DOCS_URL = 'https://openvibe.bot/docs';
const RETIRED_TOKEN_SCOPE_DEFINITIONS = Object.freeze([
    {
        id: 'control',
        label: 'control',
        title: 'Retired: robots are on OpenVibe.Bot',
        description: 'Retired on 2026-10-13, when robots moved to OpenVibe.Bot. It lets a token read, nothing more. To drive a robot, use OpenVibe.Bot\'s own API.',
        docs_url: BOT_API_DOCS_URL,
    },
    {
        id: 'vibe_coding_publish',
        label: 'vibe_coding_publish',
        title: 'Retired: feeds are on OpenVibe.Chat',
        description: 'Retired on 2026-10-24, when vibe coding feeds moved to OpenVibe.Chat. It lets a token read, nothing more.',
        docs_url: 'https://openvibe.chat/feeds',
    },
]);

const VALID_TOKEN_SCOPES = TOKEN_SCOPE_DEFINITIONS.map((scope) => scope.id);
const RETIRED_TOKEN_SCOPES = RETIRED_TOKEN_SCOPE_DEFINITIONS.map((scope) => scope.id);
const MAX_ACTIVE_API_TOKENS = 10;

function parseApiTokenScopes(rawScopes) {
    if (rawScopes !== undefined && !Array.isArray(rawScopes)) {
        return { error: 'Scopes must be an array' };
    }
    const requestedScopes = Array.isArray(rawScopes) && rawScopes.length
        ? rawScopes
        : ['chat', 'read'];
    const scopes = [...new Set(requestedScopes.filter(scope => VALID_TOKEN_SCOPES.includes(scope)))];
    const retired = [...new Set(requestedScopes.filter(scope => RETIRED_TOKEN_SCOPES.includes(scope)))];
    if (!scopes.length) {
        if (retired.includes('control')) {
            return { error: `The control scope is retired: robots have their own API on OpenVibe.Bot (${BOT_API_DOCS_URL})` };
        }
        if (retired.length) return { error: `The ${retired[0]} scope is retired` };
        return { error: 'At least one valid scope is required' };
    }
    return { scopes, ignoredScopes: retired };
}

function parseApiTokenExpiry(rawExpiresAt) {
    if (rawExpiresAt === undefined || rawExpiresAt === null || rawExpiresAt === '') {
        return { expiresAt: null };
    }
    const expiresAt = new Date(rawExpiresAt);
    if (Number.isNaN(expiresAt.getTime())) {
        return { error: 'Invalid expiresAt value' };
    }
    if (expiresAt.getTime() <= Date.now()) {
        return { error: 'Expiration must be in the future' };
    }
    return { expiresAt: expiresAt.toISOString() };
}

function normalizeApiTokenLabel(rawLabel) {
    if (typeof rawLabel !== 'string') return 'Bot Token';
    const label = rawLabel.trim();
    return label ? label.slice(0, 50) : 'Bot Token';
}

function serializeApiToken(token) {
    return {
        id: token.id,
        label: token.label,
        scopes: (() => {
            try {
                return JSON.parse(token.scopes);
            } catch {
                return [];
            }
        })(),
        created_at: token.created_at,
        last_used_at: token.last_used_at,
        expires_at: token.expires_at,
        is_active: !!token.is_active,
    };
}

router.post('/tokens', requireAuth, async (req, res) => {
    try {
        // API tokens can't create other API tokens
        if (req.authSource === 'api_token') {
            return res.status(403).json({ error: 'Cannot create tokens using an API token' });
        }
        const { scopes, expiresAt } = req.body || {};
        const label = normalizeApiTokenLabel(req.body?.label);
        const scopeResult = parseApiTokenScopes(scopes);
        if (scopeResult.error) {
            return res.status(400).json({ error: scopeResult.error });
        }
        const expiryResult = parseApiTokenExpiry(expiresAt);
        if (expiryResult.error) {
            return res.status(400).json({ error: expiryResult.error });
        }
        // Limit to 10 active tokens per user
        const existing = (await db.listApiTokens(req.user.id)).filter(t => t.is_active);
        if (existing.length >= MAX_ACTIVE_API_TOKENS) {
            return res.status(400).json({ error: `Maximum ${MAX_ACTIVE_API_TOKENS} active tokens per account` });
        }
        const result = await db.createApiToken(req.user.id, label, scopeResult.scopes, expiryResult.expiresAt);
        console.log(`[Auth] API token created: user=${req.user.username} label=${label} scopes=${scopeResult.scopes.join(',')}`);
        res.json({
            id: result.id,
            token: result.token,
            label,
            created_at: result.created_at,
            expires_at: expiryResult.expiresAt,
            scopes: scopeResult.scopes,
            // Retired scopes asked for are left off the token, and named here so the caller can tell.
            ...(scopeResult.ignoredScopes.length ? { ignored_scopes: scopeResult.ignoredScopes } : {}),
            max_active_tokens: MAX_ACTIVE_API_TOKENS,
        });
    } catch (e) {
        console.error('[Auth] Token creation error:', e.message);
        res.status(500).json({ error: 'Failed to create token' });
    }
});

router.get('/tokens', requireAuth, async (req, res) => {
    try {
        if (req.authSource === 'api_token') {
            return res.status(403).json({ error: 'Cannot list tokens using an API token' });
        }
        const tokens = (await db.listApiTokens(req.user.id)).map(serializeApiToken);
        res.json({
            tokens,
            valid_scopes: VALID_TOKEN_SCOPES,
            scope_definitions: TOKEN_SCOPE_DEFINITIONS,
            token_presets: TOKEN_PRESET_DEFINITIONS,
            retired_scopes: RETIRED_TOKEN_SCOPE_DEFINITIONS,
            max_active_tokens: MAX_ACTIVE_API_TOKENS,
            active_token_count: tokens.filter(token => token.is_active).length,
        });
    } catch (e) {
        console.error('[Auth] Token list error:', e.message);
        res.status(500).json({ error: 'Failed to list tokens' });
    }
});

router.delete('/tokens/:id', requireAuth, async (req, res) => {
    try {
        if (req.authSource === 'api_token') {
            return res.status(403).json({ error: 'Cannot revoke tokens using an API token' });
        }
        const result = await db.revokeApiToken(parseInt(req.params.id), req.user.id);
        if (!result?.changes) {
            return res.status(404).json({ error: 'Token not found or not yours' });
        }
        console.log(`[Auth] API token revoked: id=${req.params.id} user=${req.user.username}`);
        res.json({ ok: true });
    } catch (e) {
        console.error('[Auth] Token revoke error:', e.message);
        res.status(500).json({ error: 'Failed to revoke token' });
    }
});

// ── ICE / TURN server config (public — needed by unauthenticated voice chat) ─
// 12-18 (the owner: "Don't use peer to peer systems anywhere… it shouldn't show any IPs"): TURN only, no public STUN (a STUN
// server such as Google's learns the address of everyone who asks; calls are relay-only and the media server needs no
// STUN). Credentials come from server/net/turn.js: short-lived when TURN_AUTH_SECRET is configured, the static pair
// otherwise, nothing for an unauthenticated turn: URL.
router.get('/ice-servers', optionalAuth, (req, res) => {
    const servers = [];
    if (config.turn?.url) {
        const entries = turnEntries(config.turn.url, req.user ? `u${req.user.id}` : 'anon');
        if (entries.length) { servers.push(...entries); if (process.env.TURN_AUTH_SECRET) res.set('Cache-Control', 'private, max-age=300'); }
        else if (config.turn.username || config.turn.credential) console.warn('[ICE] Incomplete TURN credentials configured; TURN left out.');
    }
    res.json({ iceServers: servers });
});

module.exports = router;
// The network-wide sign-in canary probes <origin>/auth/health; this site's auth API lives under /api/auth.
module.exports.health = healthHandler;
// Exported for the sign-in tests: the constant-time comparison the callback uses for the state.
module.exports.sameString = sameString;
