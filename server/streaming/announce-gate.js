'use strict';
/**
 * Whether a go-live should announce. A same-owner camera PIP of a live host does not send a second channel
 * announcement; a cross-user PiP (a co-host's slot) announces its own channel like any stream. Lookup failures
 * fail open so a database blip never blocks the announcement.
 */
async function shouldAnnounceGoLive(stream, streamer) {
    try {
        const db = require('../db/database');
        const uid = (streamer && (streamer.id || streamer.user_id)) || (stream && stream.user_id) || null;
        return !(await db.isLivePipOfSameOwner(stream, uid));
    } catch { return true; }
}

module.exports = { shouldAnnounceGoLive };
