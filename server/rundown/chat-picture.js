'use strict';
const db = require('../db/database');
const media = require('../media-client');
const read = require('./read');
const visibility = require('./visibility');

// Anonymous, listed, non-sensitive, still kept, and the image accepted by the Rundown itself. `heard: false` leaves out
// the recording's last stored audience (TAKE_OWN_SHOWN): it is the gate before asking Media afresh, so a recording made
// public again is not held out forever by the stricter answer stored when it was not. The final check always keeps it.
async function current(id, { heard = true } = {}) {
    const shown = heard ? read.TAKE_SHOWN('r') : read.TAKE_OWN_SHOWN('r');
    const row = await db.get(`SELECT ${read.EPISODE_COLS} FROM rundown_episodes r JOIN streams st ON st.id = r.stream_id
        WHERE r.stream_id = ? AND ${shown} AND ${db.listedSql('st')}`, [id]);
    return row?.picture_url || null;
}

async function publicPicture(id) {
    if (!/^[1-9]\d{0,11}$/.test(String(id))) return null;
    const original = await current(id, { heard: false });
    if (!original) return null;
    // The files endpoint serves the entire upload. Resolve its existing public Media object for the small rendition.
    // Only accept exact Media object/file addresses; never follow an arbitrary stored URL or a signed private file.
    const match = /^(?:https:\/\/openvibe\.media)?\/(?:o\/(med_[a-zA-Z0-9]+)|f\/([a-zA-Z0-9_-][a-zA-Z0-9._-]{0,240}))$/.exec(original);
    if (!match) return null;
    const ref = match[1] || `legacy:${media.MEDIA_APP_ID}:file:${match[2]}`;
    const data = await media.getObjectV2(ref, { fresh: true, timeoutMs: 3000 });
    const file = data?.object || data;
    if (file?.visibility !== 'public' || file.app_id !== media.MEDIA_APP_ID ||
        !/^med_[a-zA-Z0-9]+$/.test(file.id) || (match[1] ? file.id !== ref : file.legacy_ref !== ref)) return null;
    // A recording: only Media's fresh, complete Everyone answers; unknown, stricter or overtaken is no picture. That
    // answer is noted (rundown_visibility) before the final check below reads it, so a write that failed stays closed.
    const parts = await visibility.vodIdsFor(id);
    if (parts.length && (await visibility.recheck(id, { fresh: true }))?.audience !== 'public') return null;
    // A remake, withdrawal or source change during either remote lookup cannot release the older answer, and the
    // full rule (the stored recording audience included) decides last.
    if ((await visibility.vodIdsFor(id)).join(',') !== parts.join(',') || await current(id) !== original) return null;
    return `https://openvibe.media/o/${file.id}?w=96`;
}
module.exports = { publicPicture };
