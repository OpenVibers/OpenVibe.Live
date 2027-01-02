'use strict';
/**
 * Always on, the channel's player (LIVE_RERUNS, off by default): GET /api/streams/channel/:username/rerun.flv plays the
 * rerun OpenRestream plays on the channel now (reruns.js playingFor), as HTTP-FLV pulled from the OpenRestream worker
 * that holds it (its playback descriptor, a loopback address on this host; no key in it), the same way a live
 * OpenRestream stream plays through /api/streams/rtmp-proxy/:id.flv.
 *
 * Only while the channel answer carries `rerun`: every CHECK_MS each playing rerun is asked again (one query a rerun,
 * not one a viewer), and its viewers' feeds end when it is no longer shown: it ended, the streamer went live (OpenRestream
 * then hands this very session to their live picture, which must never play under a Rerun chip), the slot was made
 * unlisted or the channel was banned. The page then loads the channel again.
 *
 * Viewers: the feeds open here are the rerun's viewers, counted apart from live viewers (viewers(), the channel answer
 * and GET /api/admin/openre/status). A rerun is never a stream, so they are in no stream's count.
 */
const http = require('http');
const reruns = require('./reruns');
const client = require('./openre-client');

const CHECK_MS = 5000;
const FLV_RE = /^http:\/\/127\.0\.0\.1:\d+\/live\/ses_[0-9A-HJKMNP-TV-Z]{26}\.flv$/;

const open = new Map(); // session id → Set of { res, upstream }
let timer = null;
let checking = false;

/** How many watch this rerun on Live now. */
const viewers = (sessionId) => (open.get(sessionId) || { size: 0 }).size;

function drop(sessionId, feed) {
    const set = open.get(sessionId);
    if (!set || !set.delete(feed)) return;
    if (!set.size) open.delete(sessionId);
    if (!open.size && timer) { clearInterval(timer); timer = null; }
}

function endFeed(sessionId, feed) {
    drop(sessionId, feed);
    try { feed.upstream.destroy(); } catch { /* */ }
    try { feed.res.end(); } catch { /* */ }
}

/** Every CHECK_MS while anybody watches: a rerun no longer shown ends its viewers' feeds. */
async function check() {
    if (checking) return;
    checking = true;
    try {
        for (const [sessionId, set] of [...open]) {
            if (await reruns.stillShown(sessionId) !== false) continue; // a database that cannot say now ends nobody's feed
            for (const feed of [...set]) endFeed(sessionId, feed);
        }
    } finally { checking = false; }
}

function watch(sessionId, feed) {
    if (!open.has(sessionId)) open.set(sessionId, new Set());
    open.get(sessionId).add(feed);
    if (!timer) {
        timer = setInterval(() => { check().catch((err) => console.warn('[OpenRestream] rerun check failed:', err.message)); }, CHECK_MS);
        if (timer.unref) timer.unref();
    }
}

async function route(req, res) {
    res.set('Cache-Control', 'no-store');
    try {
        if (!reruns.shown()) return res.status(404).end();
        const user = await require('../auth/usernames').activeUser(req.params.username).catch(() => null);
        const playing = user ? await reruns.playingFor(user.id) : null;
        if (!playing) return res.status(404).end();
        const pb = await client.playback(playing.session_id).catch(() => null);
        const url = pb && pb.flv && pb.flv.internal_url;
        if (!url || !FLV_RE.test(String(url))) return res.status(502).end();
        if (req.destroyed) return undefined; // the viewer left while OpenRestream was asked
        const feed = { res, upstream: null };
        feed.upstream = http.get(url, (up) => {
            if (up.statusCode !== 200) { up.resume(); drop(playing.session_id, feed); return res.status(502).end(); }
            res.writeHead(200, { 'Content-Type': 'video/x-flv', 'Cache-Control': 'no-cache, no-store', 'Transfer-Encoding': 'chunked' });
            up.on('end', () => endFeed(playing.session_id, feed));
            up.pipe(res);
        });
        feed.upstream.on('error', () => { drop(playing.session_id, feed); if (!res.headersSent) res.status(502).end(); else res.end(); });
        req.on('close', () => endFeed(playing.session_id, feed));
        watch(playing.session_id, feed);
        return undefined;
    } catch (err) {
        console.error('[OpenRestream] rerun player:', err.message);
        if (!res.headersSent) res.status(500).end();
        return undefined;
    }
}

module.exports = { route, viewers, check, CHECK_MS };
