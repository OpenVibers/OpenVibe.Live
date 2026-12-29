'use strict';
/**
 * The database reads Live makes when it (re)attaches to a media plane (webrtc-sfu.js _adoptPlane): is the stream still
 * live, is the restream's destination or the RobotStreamer setting still on? A read that fails (a hiccup: the pool
 * restarting, a timeout) is not an answer, so it never stops what the plane carries. The caller leaves the FFmpeg, the
 * relay or the recording alone and asks again here, after 1 s, 2 s, 4 s and then every 5 s, until the database answers
 * or nobody waits for it any more (a later attach lists the object again, a stop, Live's shutdown).
 */
const DELAYS_MS = [1000, 2000, 4000, 5000];

/** One try: { value } when the database answers, { error } when the read throws. */
async function readOnce(read) {
    try { return { value: await read() }; } catch (error) { return { error }; }
}

const why = (err) => String((err && err.message) || err).replace(/\s+/g, ' ').slice(0, 200);

/**
 * Ask again in the background: never waited on by the attach, so the rest of what the plane holds is taken back at
 * once. → a promise of { value } once the read answers, or null once `stillAsking()` is false. Two journal lines per
 * object, the failure and the answer, never one per try. `label` names the object (never a key or a token).
 */
function askAgain(read, { label, firstError, stillAsking = () => true, log = console.warn, delays = DELAYS_MS }) {
    log(`${label}: no answer from the database at the attach (${why(firstError)}); it goes on untouched and is asked again`);
    const began = Date.now();
    return new Promise((resolve) => {
        let tries = 0;
        const next = () => {
            const timer = setTimeout(async () => {
                if (!stillAsking()) return resolve(null);
                const answer = await readOnce(read);
                tries++;
                if (!stillAsking()) return resolve(null);
                if ('error' in answer) return next();
                log(`${label}: the database answered after ${Math.round((Date.now() - began) / 1000)} s (${tries} tries)`);
                resolve(answer);
            }, delays[Math.min(tries, delays.length - 1)]);
            timer.unref?.();
        };
        next();
    });
}

module.exports = { readOnce, askAgain, DELAYS_MS };
