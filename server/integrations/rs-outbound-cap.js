'use strict';
/**
 * One bucket for every robot_page_load call to RobotStreamer (plan-restream-accounts §4): 30 a minute across every
 * person, so a busy hour cannot pound robotstreamer.com. robotstreamer-service.js (validation, viewer counts, chat
 * and control addresses) and rs-passthrough-relay.js (the video address) take from it. Kept apart from the service so
 * the relay can use it where it runs without a database: the media plane's relay process has a bucket of its own.
 */
const WINDOW_MS = 60 * 1000;
const MAX = 30;
const CODE = 'robotstreamer.capacity';
const hits = [];

/** True and counted when a call may go out now; false (and not counted) when the minute's calls are spent. */
function allowed(now = Date.now()) {
    while (hits.length && now - hits[0] >= WINDOW_MS) hits.shift();
    if (hits.length >= MAX) return false;
    hits.push(now);
    return true;
}

/** The refusal: code robotstreamer.capacity, retryAfter in whole seconds until the oldest call leaves the window. */
function capacityError(now = Date.now()) {
    const err = new Error('RobotStreamer is busy — too many outbound calls. Try again shortly.');
    err.code = CODE;
    err.retryAfter = Math.max(1, Math.ceil((hits[0] + WINDOW_MS - now) / 1000));
    return err;
}

/** Take one call from the bucket, or throw the refusal before anything goes out. */
function take(now = Date.now()) {
    if (!allowed(now)) throw capacityError(now);
}

module.exports = { WINDOW_MS, MAX, CODE, hits, allowed, capacityError, take };
