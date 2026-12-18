/**
 * A provider that refuses a restream sign-in says what to do (server/streaming/restream-routes.js). Twitch answers
 * "redirect_mismatch — The provided redirect_uri does not match" when its developer app does not list this site's
 * callback; the owner tried to connect Twitch four times on 2026-10-16 and saw only that sentence. The page now names
 * the exact URL to add and the hand-pasted key as the way meanwhile. Other errors pass through as the provider wrote
 * them.
 *
 *   node test/restream-oauth-errors.test.js
 */
'use strict';
const assert = require('assert');
const { oauthErrorText } = require('../server/streaming/restream-routes');
const platformOAuth = require('../server/integrations/platform-oauth');
const { redirectUri } = platformOAuth;

const twitch = oauthErrorText('twitch', 'redirect_mismatch', 'The provided redirect_uri does not match');
assert.ok(twitch.startsWith('Twitch refused the sign-in because this site\'s address is not on its app\'s list.'), twitch);
assert.ok(twitch.includes(redirectUri('twitch')) && /\/api\/restream\/oauth\/twitch\/callback/.test(twitch), 'names the exact URL to add');
assert.ok(/paste the stream key into the destination by hand/.test(twitch), 'and the way meanwhile');
assert.ok(/YouTube refused the sign-in/.test(oauthErrorText('youtube', 'invalid_request', 'Invalid parameter value for redirect_uri: Mismatch')), 'a description about the redirect URI counts too');
assert.strictEqual(oauthErrorText('kick', 'access_denied', 'The user denied the request'), 'The user denied the request', 'other errors pass through');
assert.strictEqual(oauthErrorText('kick', 'access_denied', ''), 'access_denied');
assert.strictEqual(oauthErrorText('youtube', '', 'https://www.googleapis.com/youtube/v3/channels returned 500: Internal error'), 'Internal error', 'the provider URL/status prefix is stripped to plain words');
// Google's structured reason is classified once, on the intact error: the same sentence under insufficientPermissions
// is a permission block, not the "live streaming not enabled" instruction.
const ytLive = Object.assign(new Error('https://www.googleapis.com/youtube/v3/liveStreams returned 403: The user is not enabled for live streaming.'), { status: 403, errors: [{ reason: 'liveStreamingNotEnabled' }] });
assert.strictEqual(oauthErrorText('youtube', '', ytLive), platformOAuth.YOUTUBE_LIVE_NOT_ENABLED_MESSAGE, 'liveStreamingNotEnabled has the plain instruction');
const ytPerm = Object.assign(new Error('https://www.googleapis.com/youtube/v3/liveStreams returned 403: The user is not enabled for live streaming.'), { status: 403, errors: [{ reason: 'insufficientPermissions' }] });
assert.strictEqual(oauthErrorText('youtube', '', ytPerm), 'The user is not enabled for live streaming.', 'a permission block keeps its words, not the live-streaming instruction');
assert.strictEqual(oauthErrorText('youtube', '', 'https://www.googleapis.com/youtube/v3/liveStreams returned 403: The user is not enabled for live streaming.'), 'The user is not enabled for live streaming.', 'a stringified error is never re-classified as live-streaming-disabled');
console.log('restream oauth errors: all checks passed');
