'use strict';
require('./helpers/no-db-guard.js');
// server/streaming/restream-issues.js (the owner, 12-18: "detect the different error messages for restreaming or account
// linking … provide the user something better and cleaner and smooth and seamless"): every restream or link failure
// becomes one issue with a code, a plain title, one line and the one thing to do. Real-shaped inputs: ffmpeg's lines,
// platform-oauth's "<url> returned <status>: <message>", the OAuth callback's ?error=, and last_error text stored by
// older builds. The raw text (it can hold a key) never reaches the issue.
const assert = require('assert');
const I = require('../server/streaming/restream-issues');

const KEY = 'live_123456789_AbCdEfGhIjKlMnOpQrStUvWxYz';
const code = (i) => i.code;

// ── ffmpeg (sending the stream) ──
const ff = (raw, p = 'twitch') => code(I.fromFfmpeg(raw, p));
assert.strictEqual(ff(`[flv @ 0x55] Error opening output rtmps://live.twitch.tv/app/${KEY}: Input/output error`), 'key_rejected', 'Twitch hangs up on a reset key');
assert.strictEqual(ff('[rtmp @ 0x1] Server error: NetStream.Publish.BadName', 'kick'), 'key_rejected');
assert.strictEqual(ff('[tcp @ 0x2] Connection to tcp://a.rtmp.youtube.com:1935 failed: Connection refused', 'youtube'), 'ingest_unreachable');
assert.strictEqual(ff('Failed to resolve hostname ingest.typo.example: Name or service not known', 'custom'), 'host_unknown');
assert.strictEqual(ff('[tls @ 0x3] Error in the push function. TLS handshake failed', 'custom'), 'tls_failed');
assert.strictEqual(ff('av_interleaved_write_frame(): Broken pipe'), 'connection_closed');
assert.strictEqual(ff('[srt @ 0x4] Connection setup failure: connection rejected', 'custom'), 'srt_rejected');
assert.strictEqual(ff('SRT: Wrong password: passphrase does not match', 'custom'), 'srt_passphrase');
assert.strictEqual(ff('Unrecognized option \'tune\''), 'encoder_config');
assert.strictEqual(ff(''), 'unknown');
assert.strictEqual(ff('something nobody has seen'), 'unknown');

// ── platform APIs (linking, fetching the key, creating a broadcast) ──
const api = (msg, p = 'youtube') => code(I.fromPlatform(new Error(msg), p));
assert.strictEqual(api('https://www.googleapis.com/youtube/v3/liveStreams?part=cdn,snippet&mine=true returned 403: The user is not enabled for live streaming.'), 'youtube_live_not_enabled', 'the 12-18 YouTube case');
assert.strictEqual(api('YouTube liveStreams.insert returned 403: The request cannot be completed because you have exceeded your quota.'), 'quota_exceeded');
assert.strictEqual(api('https://oauth2.googleapis.com/token returned 400: invalid_grant'), 'token_revoked');
assert.strictEqual(api('https://api.twitch.tv/helix/streams/key returned 401: Invalid OAuth token', 'twitch'), 'token_revoked');
assert.strictEqual(api('https://www.googleapis.com/youtube/v3/liveBroadcasts returned 403: Request had insufficient authentication scopes.'), 'scope_missing');
assert.strictEqual(api('https://www.googleapis.com/youtube/v3/channels returned 403: youtubeSignupRequired'), 'youtube_no_channel');
assert.strictEqual(api('https://api.kick.com/public/v1/channels returned 429: Too Many Requests', 'kick'), 'rate_limited');
assert.strictEqual(api('https://api.twitch.tv/helix/users returned 503: Service Unavailable', 'twitch'), 'platform_down');
assert.strictEqual(api('Twitch OAuth is not configured (missing client id/secret in admin settings)', 'twitch'), 'link_unavailable');
assert.strictEqual(api('https://oauth2.googleapis.com/token returned 400: redirect_uri_mismatch'), 'link_config');
assert.strictEqual(api('https://www.googleapis.com/youtube/v3/liveBroadcasts returned 403: The user is blocked from live streaming. livePermissionBlocked'), 'account_restricted');
assert.strictEqual(code(I.fromPlatform({ status: 401, message: 'nope' }, 'kick')), 'token_revoked', 'a { status, message } object too');
const twitchQuota = I.fromPlatform({ status: 403, message: 'Your quota is temporarily exhausted' }, 'twitch');
assert.strictEqual(twitchQuota.code, 'rate_limited');
assert.match(twitchQuota.title, /Twitch/);
assert.doesNotMatch(JSON.stringify(twitchQuota), /YouTube|still goes out/);
assert.strictEqual(code(I.fromPlatform({ status: 400, message: 'unauthorized_client' }, 'kick')), 'link_config');
assert.strictEqual(code(I.fromPlatform({ status: 403, message: 'Forbidden' }, 'youtube')), 'unknown');
assert.strictEqual(ff('Error opening output: Input/output error', 'custom'), 'connection_closed', 'a generic error from a custom ingest does not prove its key is wrong');

// ── the link callback ──
assert.strictEqual(I.fromOAuthCallback({}, 'youtube'), null, 'no error, no issue');
assert.strictEqual(code(I.fromOAuthCallback({ error: 'access_denied' }, 'youtube')), 'link_cancelled');
assert.strictEqual(code(I.fromOAuthCallback({ error: 'redirect_uri_mismatch' }, 'youtube')), 'link_config');
assert.strictEqual(code(I.fromOAuthCallback({ error: 'invalid_request', error_description: 'state expired' }, 'twitch')), 'link_expired');

// ── stored text: this build's form, and older friendly sentences ──
for (const c of I.CODES) assert.strictEqual(I.fromStored(I.toStored(I.issue(c, 'twitch')), 'twitch').code, c, `round trip ${c}`);
assert.strictEqual(I.fromStored('Twitch rejected the stream key — check the key (and that it is a live key, not an expired one)', 'twitch').code, 'key_rejected');
assert.strictEqual(I.fromStored("Could not connect to YouTube's ingest server — it may be down or the URL/port is wrong", 'youtube').code, 'ingest_unreachable');
assert.strictEqual(I.fromStored('No response from the ingest within 20s — Restream process stopped without a message', 'kick').code, 'no_ack');
assert.strictEqual(I.fromStored('Paused after repeated failures', 'kick').code, 'paused');

// ── every issue is well formed, platform-aware and safe ──
for (const p of ['youtube', 'twitch', 'kick', 'custom', 'robotstreamer', 'nonsense']) {
    for (const c of I.CODES) {
        const i = I.issue(c, p);
        assert.ok(i.title && i.title.length <= 72, `${c}/${p}: short title (${i.title})`);
        assert.ok(i.detail && i.detail.length <= 200 && /[.!]$/.test(i.detail), `${c}/${p}: one sentence of detail`);
        assert.ok(['info', 'warn', 'error'].includes(i.tone) && ['auto', 'tap', 'none'].includes(i.retry), `${c}/${p}: tone and retry`);
        if (i.action) {
            assert.ok(['relink', 'open', 'edit', 'retry'].includes(i.action.kind) && i.action.label, `${c}/${p}: action`);
            if (i.action.kind === 'relink') assert.ok(['youtube', 'twitch', 'kick'].includes(i.action.platform), `${c}/${p}: only linkable platforms relink`);
            if (i.action.kind === 'open') assert.ok(/^https:\/\//.test(i.action.href), `${c}/${p}: https links only`);
        }
        assert.ok(!/undefined|null|\$\{/.test(JSON.stringify(i)), `${c}/${p}: no template holes`);
    }
}
assert.strictEqual(I.issue('key_rejected', 'custom').action.kind, 'edit', 'a custom destination edits its key (no dashboard to open)');
assert.strictEqual(I.issue('token_revoked', 'custom').action.kind, 'edit', 'only linked platforms offer Reconnect');
assert.strictEqual(I.issue('key_rejected', 'twitch').action.href, 'https://dashboard.twitch.tv/settings/stream');
assert.strictEqual(I.issue('nope', 'twitch').code, 'unknown');
assert.strictEqual(I.issue('constructor', 'constructor').platform, 'custom');
assert.doesNotMatch(I.safeText(I.issue('quota_exceeded', 'youtube')), /still goes out|resume on their own/);
const failed = I.forStatus(I.issue('connection_closed', 'twitch'), { status: 'failed', restartScheduled: true });
assert.deepStrictEqual([failed.retry, failed.action.kind], ['tap', 'retry']);
assert.strictEqual(I.forStatus(failed, { status: 'error', restartScheduled: true }).retry, 'auto');
assert.strictEqual(I.forStatus(I.issue('unknown', 'twitch'), { status: 'error', restartScheduled: false }).retry, 'none');
for (const raw of [`Error opening output rtmps://live.twitch.tv/app/${KEY}: Input/output error`, `https://x returned 401: token ${KEY}`]) {
    assert.ok(!JSON.stringify(I.fromFfmpeg(raw, 'twitch')).includes(KEY) && !JSON.stringify(I.fromPlatform(new Error(raw), 'twitch')).includes(KEY), 'the raw text never reaches the issue');
}
console.log(`restream-issues: ${I.CODES.length} issues, ffmpeg + platform API + link callback + stored text recognised, every issue short, actionable and safe`);
