'use strict';
/**
 * YouTube restream OAuth when the channel cannot live stream yet (owner, 12-18):
 *   - a good sign-in against a fake Google that answers liveStreams with 403 "The user is not enabled for live
 *     streaming" keeps the link (tokens + channel), marks live_status = 'not_enabled', and creates the linked destination;
 *   - the destination/status says "Linked. YouTube has not enabled live streaming on this channel yet: turn it on at
 *     youtube.com/features (it can take up to 24 hours), then press Retry";
 *   - POST /oauth/youtube/retry re-fetches the stream key with the saved token (no new login): still pending while Google
 *     answers 403, then fills the destination's server/key and clears the mark once live streaming is enabled.
 *   node --import ./test/helpers/pg-preload.mjs test/restream-youtube-link.test.js
 */
process.env.NODE_ENV = 'test';
const assert = require('assert');
const http = require('http');
const express = require('express');
const log = console.log;
console.log = () => {};
console.warn = () => {};

const db = require('../server/db/database');
const auth = require('../server/auth/auth');
auth.requireAuth = async (req, res, next) => {
    const id = Number(req.headers['x-test-user'] || 0);
    const u = id ? await db.getUserById(id) : null;
    if (u) { req.user = u; req.authSource = 'network'; return next(); }
    return res.status(401).json({ error: 'Authentication required' });
};
auth.optionalAuth = async (req, res, next) => { next(); };
const platformOAuth = require('../server/integrations/platform-oauth');
const restreamRoutes = require('../server/streaming/restream-routes');

const jsonRes = (body, status = 200) => ({
    ok: status >= 200 && status < 300, status, statusText: status === 200 ? 'OK' : 'Error',
    text: async () => JSON.stringify(body), json: async () => body,
});
let ytEnabled = false, tokenCalls = 0, liveCalls = 0;
let onLiveFetch = null;
let ytCreateCalls = 0;
let onTokenFetch = null;
let ytTokenFail = false;
let ytReason = 'liveStreamingNotEnabled';
let ytIngestUrl = 'rtmp://a.rtmp.youtube.com/live2';
global.fetch = async (url, opts = {}) => {
    const u = String(url);
    if (u === 'https://oauth2.googleapis.com/token') {
        tokenCalls++;
        if (onTokenFetch) { const hook = onTokenFetch; onTokenFetch = null; await hook(); }
        if (ytTokenFail) return jsonRes({ error: 'invalid_grant', error_description: 'Token has been revoked.' }, 400);
        return jsonRes({ access_token: 'yt-access-1', refresh_token: 'yt-refresh-1', expires_in: 3600, scope: 'https://www.googleapis.com/auth/youtube', token_type: 'Bearer' });
    }
    if (u.startsWith('https://www.googleapis.com/youtube/v3/channels')) {
        return jsonRes({ items: [{ id: 'UC_TEST_1', snippet: { title: 'Test Channel', customUrl: '@testchannel' } }] });
    }
    if (u.startsWith('https://www.googleapis.com/youtube/v3/liveStreams')) {
        liveCalls++;
        if (!ytEnabled) return jsonRes({ error: { code: 403, message: 'The user is not enabled for live streaming.', errors: [{ message: 'The user is not enabled for live streaming.', domain: 'youtube.liveBroadcast', reason: ytReason }] } }, 403);
        if (onLiveFetch) { const hook = onLiveFetch; onLiveFetch = null; await hook(); }
        if (String(opts.method || 'GET').toUpperCase() === 'POST') {
            ytCreateCalls++;
            return jsonRes({ id: 'yt-stream-1', cdn: { ingestionType: 'rtmp', ingestionInfo: { ingestionAddress: ytIngestUrl, streamKey: 'x', streamName: 'yt-key-abc' } } });
        }
        return jsonRes({ items: [] });
    }
    throw new Error(`unexpected fetch ${u}`);
};

let server;
(async () => {
    await db.initDb();
    const raw = db.getDb();
    await raw.prepare(`INSERT INTO users (id, username, display_name, email, password_hash, role) OVERRIDING SYSTEM VALUE VALUES (901, 'yts901', 'yt streamer', 'yts901@x', 'x', 'streamer')`).run();
    await db.ensureChannel(901);
    const chan = await db.getChannelByUserId(901);
    const slotId = Number((await db.createManagedStream({ user_id: 901, channel_id: chan.id, slug: 's901', title: 'Test slot', stream_key: 'key-yt-901' })).lastInsertRowid);
    await db.setSetting('google_client_id', 'test-google-client');
    await db.setSetting('google_client_secret', 'test-google-secret');

    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
        const jar = {};
        for (const part of String(req.headers.cookie || '').split(';')) {
            const i = part.indexOf('=');
            if (i > 0) jar[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
        }
        req.cookies = jar;
        next();
    });
    app.use('/api/restream', restreamRoutes);
    server = http.createServer(app).listen(0);
    const port = server.address().port;
    const call = (method, p, { user = 0, cookie = '', body = null } = {}) => new Promise((resolve, reject) => {
        const data = body ? JSON.stringify(body) : null;
        const req = http.request({ port, path: p, method, headers: { 'content-type': 'application/json', ...(user ? { 'x-test-user': String(user) } : {}), ...(cookie ? { cookie } : {}) } }, (res) => {
            let text = '';
            res.on('data', (c) => { text += c; });
            res.on('end', () => { let json = null; try { json = JSON.parse(text); } catch { /* html */ } resolve({ status: res.statusCode, headers: res.headers, text, json }); });
        });
        req.on('error', reject);
        if (data) req.write(data);
        req.end();
    });

    // Structured reason: liveStreamingNotEnabled is the pending state; insufficientPermissions is a refusal, not a link.
    assert.strictEqual(platformOAuth.isYouTubeLiveNotEnabledError({ message: '403 live streaming', errors: [{ reason: 'liveStreamingNotEnabled' }] }), true);
    assert.strictEqual(platformOAuth.isYouTubeLiveNotEnabledError({ message: 'The user is not enabled for live streaming.', errors: [{ reason: 'insufficientPermissions' }] }), false, 'a permission block is not live-streaming-disabled');
    ytReason = 'insufficientPermissions';
    await assert.rejects(() => platformOAuth.fetchConnection('youtube', 'tok'), /not enabled for live streaming/, 'a permission block is thrown, not kept as pending');
    ytReason = 'liveStreamingNotEnabled';

    // 1) Start + callback against fake Google answering 403 not-enabled: the link is kept, marked pending.
    const start = await call('GET', `/api/restream/oauth/youtube/start?managed_stream_id=${slotId}`, { user: 901 });
    assert.strictEqual(start.status, 302, start.text);
    const authUrl = new URL(start.headers.location);
    assert.strictEqual(authUrl.origin, 'https://accounts.google.com');
    const state = authUrl.searchParams.get('state');
    const cookieHeader = (start.headers['set-cookie'] || []).map((c) => c.split(';')[0]).join('; ');
    assert.match(cookieHeader, /^restream_oauth_state=/);
    const cb = await call('GET', `/api/restream/oauth/youtube/callback?code=fake-code&state=${encodeURIComponent(state)}`, { cookie: cookieHeader });
    assert.strictEqual(cb.status, 200, cb.text);
    assert.match(cb.text, /live_status\\?":\\?"not_enabled/, 'callback result carries live_status not_enabled');
    assert.match(cb.text, /Linked\. YouTube has not enabled live streaming on this channel yet/, 'callback says what to turn on');
    assert.strictEqual(tokenCalls, 1, 'token exchanged once');
    const conn = await db.getPlatformConnection(901, 'youtube');
    assert.ok(conn, 'the YouTube connection is kept');
    assert.strictEqual(conn.access_token, 'yt-access-1');
    assert.strictEqual(conn.platform_username, 'Test Channel');
    assert.strictEqual(conn.live_status, 'not_enabled');
    let dests = await db.getRestreamDestinationsForSlot(901, slotId);
    assert.strictEqual(dests.length, 1, 'the destination is provisioned and linked');
    const destId = dests[0].id;
    assert.strictEqual(Number(dests[0].connection_id), Number(conn.id));
    assert.strictEqual(dests[0].server_url, null, 'a pending link gets no default ingest URL');
    assert.ok(!dests[0].stream_key, 'no key yet');
    // Other destinations the owner has: a hand-entered one and another linked one on another slot.
    const slot2Id = Number((await db.createManagedStream({ user_id: 901, channel_id: chan.id, slug: 's901-b', title: 'Other slot', stream_key: 'key-yt-901-b' })).lastInsertRowid);
    const manual = await db.createRestreamDestination(901, { managed_stream_id: slot2Id, platform: 'youtube', name: 'Manual YT', enabled: 1, auto_start: 0, server_url: 'rtmp://manual.example/live', stream_key: 'manual-key-xyz' });
    const otherLinked = await db.createRestreamDestination(901, { managed_stream_id: slot2Id, platform: 'youtube', name: 'Other linked YT', enabled: 1, auto_start: 0, server_url: 'rtmp://old.example/live', stream_key: 'old-key-abc', connection_id: conn.id });
    const otherPending = await db.createRestreamDestination(901, { managed_stream_id: slot2Id, platform: 'youtube', name: 'Other pending YT', enabled: 1, auto_start: 0, server_url: null, stream_key: null, connection_id: conn.id });

    // 2) Status tells the destination what is happening and what to do.
    const st = await call('GET', '/api/restream/oauth/status', { user: 901 });
    assert.strictEqual(st.status, 200);
    const yt = st.json.platforms.find((p) => p.platform === 'youtube');
    assert.strictEqual(yt.connected, true);
    assert.strictEqual(yt.live_status, 'not_enabled');
    assert.strictEqual(yt.live_message, platformOAuth.YOUTUBE_LIVE_NOT_ENABLED_MESSAGE);
    assert.match(yt.live_message, /^Linked\. YouTube has not enabled live streaming on this channel yet: turn it on at youtube\.com\/features \(it can take up to 24 hours\), then press Retry$/);

    // 3) Retry without a re-login while still disabled: stays linked, says the same message, no token exchange.
    const callsBefore = liveCalls;
    const r1 = await call('POST', '/api/restream/oauth/youtube/retry', { user: 901, body: { destination_id: destId } });
    assert.strictEqual(r1.status, 200, r1.text);
    assert.strictEqual(r1.json.ok, false);
    assert.strictEqual(r1.json.linked, true);
    assert.strictEqual(r1.json.live_status, 'not_enabled');
    assert.strictEqual(r1.json.notice, platformOAuth.YOUTUBE_LIVE_NOT_ENABLED_MESSAGE);
    assert.ok(liveCalls > callsBefore, 'Retry asked Google for the stream key again');
    assert.strictEqual(tokenCalls, 1, 'Retry used the saved access token, no new login');
    assert.strictEqual((await db.getPlatformConnection(901, 'youtube')).live_status, 'not_enabled');
    dests = await db.getRestreamDestinationsForSlot(901, slotId);
    assert.ok(!dests[0].stream_key, 'still no key while disabled');

    // 4) The channel turns live streaming on, but pending stays until the selected linked destination validates and saves.
    ytEnabled = true;
    const liveBeforeInvalid = liveCalls;
    const rNoDest = await call('POST', '/api/restream/oauth/youtube/retry', { user: 901, body: {} });
    assert.strictEqual(rNoDest.status, 422, rNoDest.text);
    assert.strictEqual(liveCalls, liveBeforeInvalid, 'destination validation comes before asking the provider');
    assert.strictEqual((await db.getPlatformConnection(901, 'youtube')).live_status, 'not_enabled', 'no chosen destination leaves the pending mark');
    assert.ok(!(await db.getRestreamDestinationById(destId)).stream_key, 'and the destination unfilled');
    ytIngestUrl = 'http://not-an-ingest.example/live';
    const rBadUrl = await call('POST', '/api/restream/oauth/youtube/retry', { user: 901, body: { destination_id: destId } });
    assert.strictEqual(rBadUrl.status, 422, rBadUrl.text);
    assert.strictEqual((await db.getPlatformConnection(901, 'youtube')).live_status, 'not_enabled', 'an ingest URL that fails validation keeps the pending mark');
    assert.ok(!(await db.getRestreamDestinationById(destId)).stream_key, 'nothing saved with a bad URL');
    ytIngestUrl = 'rtmp://a.rtmp.youtube.com/live2';
    const r2 = await call('POST', '/api/restream/oauth/youtube/retry', { user: 901, body: { destination_id: destId } });
    assert.strictEqual(r2.status, 200, r2.text);
    assert.strictEqual(r2.json.ok, true);
    assert.strictEqual(r2.json.live_status, null);
    assert.strictEqual(r2.json.updated, 1, 'only the selected destination updated');
    assert.strictEqual(Number(r2.json.destination_id), Number(destId));
    assert.strictEqual(tokenCalls, 1, 'still just the one sign-in');
    const conn2 = await db.getPlatformConnection(901, 'youtube');
    assert.strictEqual(conn2.live_status, null, 'channel eligibility clears once YouTube returns a key; another slot missing a key is a slot state, not channel ineligibility');
    const otherPendingStill = await db.getRestreamDestinationById(otherPending.id);
    assert.ok(!otherPendingStill.stream_key, 'the other linked slot still has its own missing key (its Retry stays visible)');
    const stOther = await call('GET', '/api/restream/oauth/status', { user: 901 });
    const ytOther = stOther.json.platforms.find((p) => p.platform === 'youtube');
    assert.strictEqual(ytOther.live_status, null);
    assert.strictEqual(ytOther.live_message, null, 'an enabled channel never says live streaming is not enabled because of another slot');
    const dest2 = await db.getRestreamDestinationById(destId);
    assert.strictEqual(dest2.stream_key, 'yt-key-abc');
    assert.strictEqual(dest2.server_url, 'rtmp://a.rtmp.youtube.com/live2');
    assert.strictEqual(Number(dest2.connection_id), Number(conn.id));
    // Retry on the other linked slot clears the pending mark once every linked destination has its key.
    const rPending = await call('POST', '/api/restream/oauth/youtube/retry', { user: 901, body: { destination_id: otherPending.id } });
    assert.strictEqual(rPending.status, 200, rPending.text);
    assert.strictEqual(rPending.json.ok, true);
    assert.strictEqual(rPending.json.updated, 1);
    assert.strictEqual(Number(rPending.json.destination_id), Number(otherPending.id));
    assert.strictEqual((await db.getRestreamDestinationById(otherPending.id)).stream_key, 'yt-key-abc');
    assert.strictEqual((await db.getPlatformConnection(901, 'youtube')).live_status, null, 'still eligible after another linked slot gets its key');
    // Manual entries and destinations on other slots (or not the selected one) are left alone.
    const manualAfter = await db.getRestreamDestinationById(manual.id);
    assert.strictEqual(manualAfter.stream_key, 'manual-key-xyz', 'manual entry untouched by a linked Retry');
    assert.strictEqual(manualAfter.server_url, 'rtmp://manual.example/live');
    assert.strictEqual(manualAfter.connection_id, null, 'manual entry stays unlinked');
    const otherAfter = await db.getRestreamDestinationById(otherLinked.id);
    assert.strictEqual(otherAfter.stream_key, 'old-key-abc', 'another slot\'s linked destination is not rewritten');
    assert.strictEqual(otherAfter.server_url, 'rtmp://old.example/live');
    // Even when a manual destination id is passed, the manual entry is never rewritten.
    const liveBeforeManual = liveCalls;
    const r3 = await call('POST', '/api/restream/oauth/youtube/retry', { user: 901, body: { destination_id: manual.id } });
    assert.strictEqual(r3.status, 422, r3.text);
    assert.strictEqual(liveCalls, liveBeforeManual, 'a manual destination never asks YouTube');
    assert.strictEqual((await db.getRestreamDestinationById(manual.id)).stream_key, 'manual-key-xyz');
    const st2 = await call('GET', '/api/restream/oauth/status', { user: 901 });
    const yt2 = st2.json.platforms.find((p) => p.platform === 'youtube');
    assert.strictEqual(yt2.connected, true);
    assert.strictEqual(yt2.live_status, null);
    assert.strictEqual(yt2.live_message, null);

    // A pending callback onto a slot that already has a manual destination leaves that manual key and URL alone.
    await raw.prepare(`INSERT INTO users (id, username, display_name, email, password_hash, role) OVERRIDING SYSTEM VALUE VALUES (902, 'yts902', 'yt manual', 'yts902@x', 'x', 'streamer')`).run();
    await db.ensureChannel(902);
    const chan2 = await db.getChannelByUserId(902);
    const slot3Id = Number((await db.createManagedStream({ user_id: 902, channel_id: chan2.id, slug: 's902', title: 'Manual slot', stream_key: 'key-yt-902' })).lastInsertRowid);
    const manualKeep = await db.createRestreamDestination(902, { managed_stream_id: slot3Id, platform: 'youtube', name: 'Manual Keep', enabled: 1, auto_start: 0, server_url: 'rtmp://manual-keep.example/live', stream_key: 'manual-keep-key' });
    ytEnabled = false;
    const start2 = await call('GET', `/api/restream/oauth/youtube/start?managed_stream_id=${slot3Id}`, { user: 902 });
    const state2 = new URL(start2.headers.location).searchParams.get('state');
    const cookie2 = (start2.headers['set-cookie'] || []).map((c) => c.split(';')[0]).join('; ');
    const cb2 = await call('GET', `/api/restream/oauth/youtube/callback?code=fake-code&state=${encodeURIComponent(state2)}`, { user: 902, cookie: cookie2 });
    assert.strictEqual(cb2.status, 200, cb2.text);
    assert.match(cb2.text, /live_status\\?":\\?"not_enabled/, 'the second link is kept too');
    const manualKept = await db.getRestreamDestinationById(manualKeep.id);
    assert.strictEqual(manualKept.stream_key, 'manual-keep-key', 'the manual key is kept');
    assert.strictEqual(manualKept.server_url, 'rtmp://manual-keep.example/live', 'and never paired with the default URL');
    assert.strictEqual(manualKept.connection_id, null, 'the callback does not take over a manual destination');
    assert.ok(await db.getPlatformConnection(902, 'youtube'), 'the account link itself is saved');

    // A retry that finishes after a reconnect to another channel (same connection row) or a destination edit must
    // not save the old channel's key or clear the new state: captured channel and destination revision must match.
    {
        await raw.prepare(`INSERT INTO users (id, username, display_name, email, password_hash, role) OVERRIDING SYSTEM VALUE VALUES (903, 'yts903', 'yt race', 'yts903@x', 'x', 'streamer')`).run();
        await db.ensureChannel(903);
        const chan3 = await db.getChannelByUserId(903);
        const slot4Id = Number((await db.createManagedStream({ user_id: 903, channel_id: chan3.id, slug: 's903', title: 'Race slot', stream_key: 'key-yt-903' })).lastInsertRowid);
        ytEnabled = false;
        const start3 = await call('GET', `/api/restream/oauth/youtube/start?managed_stream_id=${slot4Id}`, { user: 903 });
        const state3 = new URL(start3.headers.location).searchParams.get('state');
        const cookie3 = (start3.headers['set-cookie'] || []).map((c) => c.split(';')[0]).join('; ');
        const cb3 = await call('GET', `/api/restream/oauth/youtube/callback?code=fake-code&state=${encodeURIComponent(state3)}`, { user: 903, cookie: cookie3 });
        assert.strictEqual(cb3.status, 200, cb3.text);
        const conn3 = await db.getPlatformConnection(903, 'youtube');
        const dest3 = (await db.getRestreamDestinationsForSlot(903, slot4Id))[0];
        assert.ok(conn3 && dest3 && !dest3.stream_key);

        // 1) Reconnect to a different YouTube channel while Retry is waiting on Google.
        ytEnabled = true;
        onLiveFetch = async () => {
            await db.upsertPlatformConnection(903, 'youtube', {
                platform_user_id: 'UC_RECONNECTED', platform_username: 'Reconnected Channel', channel_url: null,
                access_token: 'yt-access-2', refresh_token: 'yt-refresh-2', token_expires_at: Date.now() + 3600000,
                scope: 'https://www.googleapis.com/auth/youtube', live_status: 'not_enabled',
            });
        };
        const createsBefore = ytCreateCalls;
        const race1 = await call('POST', '/api/restream/oauth/youtube/retry', { user: 903, body: { destination_id: dest3.id } });
        assert.strictEqual(race1.status, 409, race1.text);
        assert.strictEqual(ytCreateCalls, createsBefore, 'a link that changed during lookup creates no stream on the old channel');
        assert.match(race1.json.error, /changed while fetching the key/);
        const conn3After = await db.getPlatformConnection(903, 'youtube');
        assert.strictEqual(conn3After.platform_user_id, 'UC_RECONNECTED', 'the new channel stays on the connection');
        assert.strictEqual(conn3After.live_status, 'not_enabled', 'the old retry did not clear the new channel state');
        assert.ok(!(await db.getRestreamDestinationById(dest3.id)).stream_key, 'the old channel key was not written');

        // 2) Edit the destination while Retry is waiting on Google (same channel): revision guard rolls back both writes.
        onLiveFetch = async () => {
            await db.updateRestreamDestination(dest3.id, { stream_key: 'typed-by-owner' });
        };
        const race2 = await call('POST', '/api/restream/oauth/youtube/retry', { user: 903, body: { destination_id: dest3.id } });
        assert.strictEqual(race2.status, 409, race2.text);
        assert.strictEqual((await db.getRestreamDestinationById(dest3.id)).stream_key, 'typed-by-owner', 'the edited destination keeps its key');
        assert.strictEqual((await db.getPlatformConnection(903, 'youtube')).live_status, 'not_enabled', 'channel state rolled back with the destination');
    }

    // A relink while an in-flight token refresh is waiting must not overwrite the new channel's credentials (the
    // refresh write is bound to the captured connection generation), and a relink to another channel clears the old
    // channel's refresh token instead of carrying it over.
    {
        await raw.prepare(`INSERT INTO users (id, username, display_name, email, password_hash, role) OVERRIDING SYSTEM VALUE VALUES (904, 'yts904', 'yt refresh race', 'yts904@x', 'x', 'streamer')`).run();
        await db.ensureChannel(904);
        const chan4 = await db.getChannelByUserId(904);
        const slot5Id = Number((await db.createManagedStream({ user_id: 904, channel_id: chan4.id, slug: 's904', title: 'Refresh slot', stream_key: 'key-yt-904' })).lastInsertRowid);
        ytEnabled = false;
        const start4 = await call('GET', `/api/restream/oauth/youtube/start?managed_stream_id=${slot5Id}`, { user: 904 });
        const state4 = new URL(start4.headers.location).searchParams.get('state');
        const cookie4 = (start4.headers['set-cookie'] || []).map((c) => c.split(';')[0]).join('; ');
        const cb4 = await call('GET', `/api/restream/oauth/youtube/callback?code=fake-code&state=${encodeURIComponent(state4)}`, { user: 904, cookie: cookie4 });
        assert.strictEqual(cb4.status, 200, cb4.text);
        const conn4 = await db.getPlatformConnection(904, 'youtube');
        const dest4 = (await db.getRestreamDestinationsForSlot(904, slot5Id))[0];
        await db.run('UPDATE platform_connections SET token_expires_at = ? WHERE id = ?', [Date.now() - 1000, conn4.id]);
        ytEnabled = true;
        onTokenFetch = async () => {
            await db.upsertPlatformConnection(904, 'youtube', {
                platform_user_id: 'UC_NEW_DURING_REFRESH', platform_username: 'New During Refresh', channel_url: null,
                access_token: 'new-access-2', refresh_token: 'new-refresh-2', token_expires_at: Date.now() + 3600000,
                scope: 'https://www.googleapis.com/auth/youtube', live_status: 'not_enabled',
            });
        };
        const refreshRace = await call('POST', '/api/restream/oauth/youtube/retry', { user: 904, body: { destination_id: dest4.id } });
        assert.strictEqual(refreshRace.status, 409, refreshRace.text);
        const conn4After = await db.getPlatformConnection(904, 'youtube');
        assert.strictEqual(conn4After.platform_user_id, 'UC_NEW_DURING_REFRESH');
        assert.strictEqual(conn4After.access_token, 'new-access-2', 'the old refresh did not write its access token');
        assert.strictEqual(conn4After.refresh_token, 'new-refresh-2', 'the old refresh did not write the previous channel refresh token');
        assert.strictEqual(conn4After.live_status, 'not_enabled');
        assert.ok(!(await db.getRestreamDestinationById(dest4.id)).stream_key);
        // Same-channel reconnect keeps a missing refresh token; switching channels clears the old channel's refresh token.
        const same = await db.upsertPlatformConnection(904, 'youtube', {
            platform_user_id: 'UC_NEW_DURING_REFRESH', platform_username: 'New During Refresh', channel_url: null,
            access_token: 'new-access-3', refresh_token: null, token_expires_at: Date.now() + 3600000, scope: 'youtube', live_status: null,
        });
        assert.strictEqual(same.refresh_token, 'new-refresh-2', 'same channel reconnect can keep the refresh token');
        const switched = await db.upsertPlatformConnection(904, 'youtube', {
            platform_user_id: 'UC_SWITCHED_AGAIN', platform_username: 'Switched', channel_url: null,
            access_token: 'new-access-4', refresh_token: null, token_expires_at: Date.now() + 3600000, scope: 'youtube', live_status: null,
        });
        assert.strictEqual(switched.refresh_token, null, 'switching channels clears the old channel refresh token');
        // Two unknown channel IDs are not a verified identity match: earlier credentials are not retained.
        const anon1 = await db.upsertPlatformConnection(904, 'youtube', {
            platform_user_id: null, platform_username: 'Unknown', channel_url: null,
            access_token: 'anon-access-1', refresh_token: 'anon-refresh-1', token_expires_at: Date.now() + 3600000,
            scope: 'youtube', live_status: null,
        });
        const anon2 = await db.upsertPlatformConnection(904, 'youtube', {
            platform_user_id: null, platform_username: 'Unknown', channel_url: null,
            access_token: 'anon-access-2', refresh_token: null, token_expires_at: Date.now() + 3600000,
            scope: 'youtube', live_status: null,
        });
        assert.strictEqual(anon1.refresh_token, 'anon-refresh-1');
        assert.strictEqual(anon2.refresh_token, null, 'no verified channel id means no refresh-token retention');

        // A failed refresh after a relink must not return the previous channel's access token to the caller.
        const conn5 = await db.upsertPlatformConnection(904, 'youtube', {
            platform_user_id: 'UC_FAILED_REFRESH', platform_username: 'Failed Refresh', channel_url: null,
            access_token: 'old-access-5', refresh_token: 'old-refresh-5', token_expires_at: Date.now() - 1000,
            scope: 'youtube', live_status: 'not_enabled',
        });
        ytTokenFail = true;
        onTokenFetch = async () => {
            await db.upsertPlatformConnection(904, 'youtube', {
                platform_user_id: 'UC_NEW_ON_FAILED_REFRESH', platform_username: 'New On Failed Refresh', channel_url: null,
                access_token: 'new-access-6', refresh_token: 'new-refresh-6', token_expires_at: Date.now() + 3600000,
                scope: 'youtube', live_status: 'not_enabled',
            });
        };
        const refreshFailRace = await call('POST', '/api/restream/oauth/youtube/retry', { user: 904, body: { destination_id: dest4.id } });
        ytTokenFail = false;
        assert.strictEqual(refreshFailRace.status, 409, refreshFailRace.text);
        const conn5After = await db.getPlatformConnection(904, 'youtube');
        assert.strictEqual(conn5After.platform_user_id, 'UC_NEW_ON_FAILED_REFRESH');
        assert.strictEqual(conn5After.access_token, 'new-access-6');
        assert.strictEqual(conn5After.refresh_token, 'new-refresh-6');
        assert.ok(conn5.id !== undefined && conn5After.id === conn5.id);
    }

    // A relink can appear between a guarded token write and the follow-up read: discard the old token.
    {
        const expConn = await db.upsertPlatformConnection(904, 'youtube', {
            platform_user_id: 'UC_POST_READ', platform_username: 'Post Read', channel_url: null,
            access_token: 'old-access', refresh_token: 'old-refresh', token_expires_at: Date.now() - 1000,
            scope: 'youtube', live_status: null,
        });
        const realUpdateTokens = db.updatePlatformConnectionTokens;
        let bumped = false;
        db.updatePlatformConnectionTokens = async (...args) => {
            const row = await realUpdateTokens(...args);
            if (row && !bumped) { bumped = true; return { ...row, generation: Number(row.generation) + 1 }; }
            return row;
        };
        try {
            const raced = await platformOAuth.getValidAccessToken(expConn);
            assert.strictEqual(raced, null, 'a newer link generation in the follow-up read discards the refreshed token');
        } finally { db.updatePlatformConnectionTokens = realUpdateTokens; }
    }

    // The opener UI has the pending message, the Retry action, and surfaces callback errors on every channel.
    const guide = require('fs').readFileSync(require('path').join(__dirname, '..', 'public', 'js', 'guides-live.js'), 'utf8');
    const studio = require('fs').readFileSync(require('path').join(__dirname, '..', 'public', 'js', 'broadcast-workspace.js'), 'utf8');
    for (const src of [guide, studio]) {
        assert.match(src, /\/restream\/oauth\/\$\{(?:plat|platform)\}\/retry/, 'UI has the Retry endpoint');
        assert.match(src, /destination_id/, 'Retry names the selected destination');
        assert.match(src, /\.connection_id != null && !\w+\.has_key/, 'Retry is tracked by the linked slot, never a manual row');
        assert.match(src, /Linked\. YouTube has not enabled live streaming on this channel yet/, 'UI shows the pending message');
        assert.match(src, /addEventListener\('storage'/, 'UI listens to the callback storage channel too');
        assert.match(src, /sign-in window closed before it finished/, 'a closed popup says why instead of just resetting');
    }
    log('restream youtube link: 403 keeps the link + destination, status explains, Retry fetches the key without relogin');
    server.close();
    await db.close();
    process.exit(0);
})().catch((err) => { console.error(err); try { server && server.close(); } catch { /* */ } process.exit(1); });
