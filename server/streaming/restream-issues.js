'use strict';
/**
 * Restream and account-link problems, recognised and said plainly (the owner, 12-18: "detect the different error
 * messages for restreaming or account linking or other stuff like that and provide the user something better and
 * cleaner and smooth and seamless").
 *
 * Every failure becomes one issue with a code, a short title, one line of what is going on, and the one thing to do
 * next, instead of a platform's raw text:
 *
 *   { code, platform, title, detail, tone: 'info' | 'warn' | 'error',
 *     retry: 'auto' (we keep trying, nothing to do) | 'tap' (fixed on their side, then try again) | 'none' (ours),
 *     action?: { kind: 'relink' | 'open' | 'edit' | 'retry', label, href?, platform? } }   (none: nothing to press)
 *
 * Sources:
 *   fromFfmpeg(raw, platform)            the restream process's last stderr lines (the push to the platform)
 *   fromPlatform(err, platform)          a platform API failure ("<url> returned 403: …" from platform-oauth.js,
 *                                        or { status, message })
 *   fromOAuthCallback(query, platform)   the provider's ?error= on the link callback (null when there is none)
 *   fromStored(text, platform)           a last_error saved by an older build (friendly text) or by this one
 *                                        ("code: title — detail"), so cooled-down destinations read the same
 * The raw text never reaches the page: it can carry a key or a token. Server logs keep it.
 * Plain module, no I/O, so OpenRestream can use the same catalog (to move into openvibe-sdk).
 */

const PLATFORMS = {
    youtube: { name: 'YouTube', keys: 'https://studio.youtube.com/', help: 'https://support.google.com/youtube/answer/2474026' },
    twitch: { name: 'Twitch', keys: 'https://dashboard.twitch.tv/settings/stream', help: 'https://help.twitch.tv/' },
    kick: { name: 'Kick', keys: 'https://kick.com/dashboard/settings/stream', help: 'https://help.kick.com/' },
    facebook: { name: 'Facebook', keys: 'https://www.facebook.com/live/producer', help: 'https://www.facebook.com/help/' },
    x: { name: 'X', keys: 'https://studio.x.com/producer', help: 'https://help.x.com/' },
    robotstreamer: { name: 'RobotStreamer', keys: null, help: null },
    custom: { name: 'the destination', keys: null, help: null },
};
const LINKABLE = new Set(['youtube', 'twitch', 'kick']);

function plat(platform) {
    const id = String(platform || 'custom').toLowerCase();
    const base = PLATFORMS[id] || PLATFORMS.custom;
    return { id: PLATFORMS[id] ? id : 'custom', ...base, Name: base.name.charAt(0).toUpperCase() + base.name.slice(1) };   // Name: at a sentence's start
}

/** The catalog: code → (platform) → issue fields. Titles are short; details are one sentence a streamer can act on. */
const CATALOG = {
    // ── Linking an account ──
    link_cancelled: (p) => ({ tone: 'info', retry: 'tap', title: `${p.Name} isn't linked`, detail: `The ${p.name} sign-in was closed before it finished.`, action: relink(p, `Link ${p.name}`) }),
    link_expired: (p) => ({ tone: 'info', retry: 'tap', title: 'That sign-in ran out of time', detail: `Start the ${p.name} link again; it only takes a moment.`, action: relink(p, `Link ${p.name}`) }),
    link_unavailable: (p) => ({ tone: 'warn', retry: 'none', title: `Linking ${p.name} is not set up yet`, detail: `Paste your ${p.name} stream key instead; linking will come back without you doing anything.`, action: edit('Add a key') }),
    token_revoked: (p) => ({ tone: 'warn', retry: 'tap', title: `${p.Name} signed OpenVibe out`, detail: `The link was removed or expired on ${p.name}'s side. Reconnect once and restreaming picks up again.`, action: relink(p, `Reconnect ${p.name}`) }),
    scope_missing: (p) => ({ tone: 'warn', retry: 'tap', title: `OpenVibe needs one more ${p.name} permission`, detail: `Reconnect and allow access to your stream key; nothing else changes.`, action: relink(p, `Reconnect ${p.name}`) }),
    youtube_live_not_enabled: () => ({ tone: 'info', retry: 'auto', title: "Live streaming isn't on for this YouTube channel yet", detail: 'Turn it on once at youtube.com/features. YouTube can take up to 24 hours; OpenVibe keeps checking and starts by itself.', action: open('Turn on live streaming', 'https://www.youtube.com/features') }),
    youtube_no_channel: () => ({ tone: 'warn', retry: 'tap', title: 'This Google account has no YouTube channel', detail: 'Create a channel, or reconnect with the Google account that owns yours.', action: open('Create a channel', 'https://www.youtube.com/create_channel') }),
    account_restricted: (p) => ({ tone: 'error', retry: 'none', title: `${p.Name} has paused live streaming on this account`, detail: `${p.Name} shows the reason in its own settings.`, action: p.help ? open(`Open ${p.name} help`, p.help) : null }),
    quota_exceeded: () => ({ tone: 'info', retry: 'auto', title: 'YouTube is rationing OpenVibe for a while', detail: 'Your stream still goes out on the saved key; new YouTube broadcasts resume on their own.', action: null }),
    rate_limited: (p) => ({ tone: 'info', retry: 'auto', title: `${p.Name} asked us to slow down`, detail: 'Trying again in a moment, nothing to do.', action: null }),
    platform_down: (p) => ({ tone: 'info', retry: 'auto', title: `${p.Name} is having trouble`, detail: `It's on ${p.name}'s side; OpenVibe keeps trying.`, action: null }),
    link_config: (p) => ({ tone: 'error', retry: 'none', title: `${p.Name} refused OpenVibe's sign-in`, detail: "It's a setting on our side and we've been told. Paste a stream key to restream now.", action: edit('Add a key') }),
    // ── Sending the stream ──
    key_rejected: (p) => ({ tone: 'error', retry: 'tap', title: `${p.Name} didn't accept the stream key`, detail: `Keys change when they're reset, and one key can only take one stream. Copy a fresh key from ${p.name}.`, action: p.keys ? open(`Get a fresh key`, p.keys) : edit('Update the key') }),
    host_unknown: () => ({ tone: 'error', retry: 'tap', title: "That server address doesn't exist", detail: 'Check the server URL for a typo.', action: edit('Fix the address') }),
    ingest_unreachable: (p) => ({ tone: 'warn', retry: 'auto', title: `Can't reach ${p.name}`, detail: "It may be down for a moment, or the address or port is wrong. OpenVibe keeps trying.", action: edit('Check the address') }),
    tls_failed: (p) => ({ tone: 'warn', retry: 'tap', title: `Secure connection to ${p.name} failed`, detail: "Use the platform's own rtmps:// address, or plain rtmp:// if it offers one.", action: edit('Check the address') }),
    connection_closed: (p) => ({ tone: 'info', retry: 'auto', title: `${p.Name} hung up`, detail: 'Usually a short hiccup on their side; reconnecting by itself. If it keeps happening, the key may be in use elsewhere.', action: null }),
    no_ack: (p) => ({ tone: 'warn', retry: 'auto', title: `${p.Name} isn't taking the stream`, detail: 'Nothing came back from the ingest. OpenVibe keeps trying; check the key if this stays.', action: edit('Check the key') }),
    srt_passphrase: () => ({ tone: 'error', retry: 'tap', title: 'The SRT passphrase was refused', detail: "It must match the receiver's exactly (10 to 79 characters).", action: edit('Fix the passphrase') }),
    srt_rejected: () => ({ tone: 'error', retry: 'tap', title: 'The SRT receiver turned us away', detail: 'Check the host, port and stream ID, and that the receiver is listening.', action: edit('Check the settings') }),
    encoder_config: () => ({ tone: 'error', retry: 'none', title: 'Our encoder settings were refused', detail: "That's on our side and it's logged. Try a different quality preset meanwhile.", action: edit('Change quality') }),
    encoder_missing: () => ({ tone: 'error', retry: 'none', title: "Restreaming isn't available on this server right now", detail: "That's on our side and it's logged.", action: null }),
    platform_offline: (p) => ({ tone: 'warn', retry: 'auto', title: `${p.Name} doesn't show you live yet`, detail: `OpenVibe is sending, but ${p.name} hasn't started the stream on its side. Check ${p.name}'s stream settings.`, action: p.keys ? open(`Open ${p.name}`, p.keys) : undefined }),
    paused: (p) => ({ tone: 'warn', retry: 'auto', title: `Paused ${p.name} after repeated failures`, detail: 'OpenVibe tries again by itself after a short break, or now if you ask.', action: retry('Try now') }),
    unknown: (p) => ({ tone: 'warn', retry: 'auto', title: `${p.Name} stopped the restream`, detail: 'OpenVibe is trying again.', action: null }),
};

function relink(p, label) { return LINKABLE.has(p.id) ? { kind: 'relink', label, platform: p.id } : edit('Update the key'); }
function open(label, href) { return { kind: 'open', label, href }; }
function edit(label) { return { kind: 'edit', label }; }
function retry(label) { return { kind: 'retry', label }; }

/** One issue, by code, for a platform. An unknown code is 'unknown'. */
function issue(code, platform) {
    const p = plat(platform);
    const c = CATALOG[code] ? code : 'unknown';
    const out = { code: c, platform: p.id, ...CATALOG[c](p) };
    if (!out.action) delete out.action;   // nothing to press: OpenVibe is handling it
    return out;
}

/** The restream process's stderr (ffmpeg's last lines). */
function ffmpegCode(t) {
    if (!t.trim()) return 'unknown';
    if (/srt|SRT/.test(t) && /passphrase|encrypt|crypto|Wrong password/i.test(t)) return 'srt_passphrase';
    if (/SRT.*(Connection setup failure|rejected|timeout)/i.test(t)) return 'srt_rejected';
    if (/NetStream\.Publish\.BadName|Authentication|Unauthorized|\b403\b|Access denied|invalid stream key|bad name|not authorized|Publish rejected|rejected the stream key/i.test(t)) return 'key_rejected';
    if (/Name or service not known|Temporary failure in name resolution|getaddrinfo|could not resolve|resolve the ingest host/i.test(t)) return 'host_unknown';
    if (/Error opening output/i.test(t) && /End of file|Input\/output error|pull function/i.test(t)) return 'key_rejected';
    if (/refused the stream as it started/i.test(t)) return 'key_rejected';
    if (/Connection refused|No route to host|Network is unreachable|Connection timed out|timed out|Failed to connect|Cannot open connection|Could not connect to/i.test(t)) return 'ingest_unreachable';
    if (/TLS|SSL|gnutls|handshake|certificate/i.test(t)) return 'tls_failed';
    if (/No response from the ingest|no output progress/i.test(t)) return 'no_ack';
    if (/Broken pipe|Connection reset|End of file|EOF|I\/O error|Input\/output error|Server closed|closed the connection/i.test(t)) return 'connection_closed';
    if (/Unrecognized option|Invalid argument|Option .* not found|Encoder configuration was rejected/i.test(t)) return 'encoder_config';
    if (/ffmpeg is not installed|(No such file|not found).*ffmpeg|ffmpeg.*(No such file|not found)/i.test(t)) return 'encoder_missing';
    if (/platform reports offline/i.test(t)) return 'platform_offline';
    if (/Paused after repeated failures|gave up after repeated failures|circuit/i.test(t)) return 'paused';
    return 'unknown';
}
function fromFfmpeg(raw, platform) { return issue(ffmpegCode(String(raw || '')), platform); }

/** A platform API failure: platform-oauth.js throws "<url> returned <status>: <message>". */
function platformCode(status, msg, platform) {
    const m = String(msg || '');
    if (/liveStreamingNotEnabled|not enabled for live streaming|live streaming is not enabled/i.test(m)) return 'youtube_live_not_enabled';
    if (/youtubeSignupRequired|no (youtube )?channel|channelNotFound|does not have a YouTube channel/i.test(m)) return 'youtube_no_channel';
    if (/quotaExceeded|dailyLimitExceeded|exceeded your quota|\bquota\b/i.test(m)) return 'quota_exceeded';
    if (/invalid_grant|token (has been )?(expired|revoked)|Invalid OAuth token|invalid access token|Token has been expired or revoked|unauthorized_client/i.test(m) || status === 401) return 'token_revoked';
    if (/insufficient(Permissions|_scope)|insufficient authentication scopes|missing (the )?scope|ACCESS_TOKEN_SCOPE_INSUFFICIENT|forbidden.*scope/i.test(m)) return 'scope_missing';
    if (/redirect_uri_mismatch|invalid_client|OAuth is not configured/i.test(m)) return /not configured/i.test(m) ? 'link_unavailable' : 'link_config';
    if (/suspend|banned|terminated|liveStreamingDisabled|restricted|livePermissionBlocked/i.test(m)) return 'account_restricted';
    if (status === 429 || /rateLimitExceeded|too many requests|rate limit/i.test(m)) return 'rate_limited';
    if (status >= 500 && status < 600) return 'platform_down';
    if (status === 403 && platform === 'youtube') return 'scope_missing';
    return 'unknown';
}
function fromPlatform(err, platform) {
    const text = String((err && (err.message || err.error)) || err || '');
    const m = text.match(/returned (\d{3}):\s*([\s\S]*)$/);
    const status = Number((err && err.status) || (m && m[1]) || 0);
    return issue(platformCode(status, m ? m[2] : text, String(platform || '').toLowerCase()), platform);
}

/** The provider's error on the link callback (?error=access_denied …), or null when the callback has none. */
function fromOAuthCallback(query, platform) {
    const e = String((query && query.error) || '');
    if (!e) return null;
    const d = String((query && query.error_description) || '');
    if (/access_denied|user_denied|cancel/i.test(e + ' ' + d)) return issue('link_cancelled', platform);
    if (/state|expired|timeout/i.test(e + ' ' + d)) return issue('link_expired', platform);
    if (/redirect_uri|invalid_client|unauthorized_client/i.test(e + ' ' + d)) return issue('link_config', platform);
    if (/scope/i.test(e + ' ' + d)) return issue('scope_missing', platform);
    if (/temporarily_unavailable|server_error/i.test(e)) return issue('platform_down', platform);
    return issue('unknown', platform);
}

/** "code: title — detail" (this build) or an older friendly sentence, as stored in last_error. */
function toStored(i) { return `${i.code}: ${i.title}${i.detail ? ` — ${i.detail}` : ''}`; }
function fromStored(text, platform) {
    const t = String(text || '');
    const m = t.match(/^([a-z_]{3,40}): /);
    if (m && CATALOG[m[1]]) return issue(m[1], platform);
    const p = platformCode(0, t, String(platform || '').toLowerCase());
    return p !== 'unknown' ? issue(p, platform) : fromFfmpeg(t, platform);
}

module.exports = { issue, fromFfmpeg, fromPlatform, fromOAuthCallback, fromStored, toStored, CODES: Object.keys(CATALOG), PLATFORMS };
