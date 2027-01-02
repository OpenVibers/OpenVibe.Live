/**
 * OpenVibe.Live — a live stream's cheap preview_url
 *
 * A live card's hover preview does not need a second encode: while a stream is being recorded, Media already serves the
 * recording's DVR as an EVENT HLS playlist at the live edge (GET /v/<vod>/dvr.m3u8, server/public/routes.js in
 * OpenVibe.Media). It is full-resolution, not a low-bitrate ladder, but it costs one request and no extra copy — the
 * closest thing Live already has to a live preview, so that is what a live stream's preview_url names.
 *
 * The playlist exists only for an MP4 recording in progress, and never for a private one: Media answers 404 otherwise
 * (which a page sees as a CORS error). 2027-01-01 (bhavv, a browser stream in VP8): the home card and the feed's hover
 * previews asked for it anyway, four times each, and showed the still. So the recorder says what it knows (recorder.js
 * `container`, `visibility`): a WebM recording (VP8/VP9 or sound alone from WebRTC, a MediaRecorder upload) or a
 * private one names nothing. A recording whose container Live does not know (another service's) is named as before.
 * Null when there is no active recording to preview.
 */
'use strict';
const media = require('../media-client');

/** The preview URL for one live stream right now, or null. */
function previewUrlFor(streamId, { recorder = null } = {}) {
    try {
        const rec = (recorder || require('../streaming/recorder')).activeRecordings.get(Number(streamId));
        if (!rec || !rec.vodId || rec.container === 'webm' || rec.visibility === 'private') return null;
        return media.vodDvrPlaylistUrl(rec.vodId);
    } catch { return null; }
}

/** Set preview_url on each stream row (null when there is nothing to preview). */
function attach(streams, opts = {}) {
    for (const s of streams || []) {
        if (s && s.id != null) s.preview_url = previewUrlFor(s.id, opts);
    }
    return streams;
}

module.exports = { previewUrlFor, attach };
