'use strict';
/**
 * GET|POST /internal/lineage/resolve: the canonical channel/owner resolver (./resolver.js) for other
 * services (Pulse, OpenRestream, Media, creator UI). Service token only (aud openvibe.live, capability
 * live.lineage.resolve), loopback only.
 *
 *   GET  ?slug=&parent_slug=&channel_id=&stream_id=&slot_id=&vod_id=&clip_id=&media_object_id=
 *        &owner_subject=&live_user_id=&network_user_id=&display_name=
 *   POST lineage.resolve-request@1 (JSON)
 *
 * Every well-formed request is answered 200 with a lineage.resolution@1, resolved or unresolved
 * (a conflict, a display name alone, Media down); a malformed one is 400 lineage.invalid_request.
 *
 *   GET  /internal/lineage/streams/:id/recording-visibility   who may see the stream's recording (./recording-visibility.js)
 */
const express = require('express');
const { http } = require('openvibe-contracts');
const { guard } = require('../net/service-guard');
const resolver = require('./resolver');
const unresolved = require('./unresolved');

const router = express.Router();
router.use(guard('live.lineage.resolve'));

async function answer(req, res, raw, flat) {
    const { input, error } = resolver.normalizeRequest(raw, { flat });
    if (error) return http.sendProblem(res, 400, 'lineage.invalid_request', { detail: error });
    try {
        const out = await resolver.resolve(input);
        await unresolved.record(input, out, req.principal && req.principal.sub);   // the operator view (D20)
        res.set('Cache-Control', 'no-store').json(out);
    } catch (err) {
        console.warn('[Lineage] resolve failed:', err.message);
        http.sendProblem(res, 500, 'lineage.failed', { detail: 'the resolver failed' });
    }
}

router.get('/resolve', async (req, res) => await answer(req, res, req.query, true));
router.post('/resolve', express.json({ limit: '16kb' }), async (req, res) => await answer(req, res, req.body, false));

// Who may see this stream's recording, also when it was not recorded (OpenVibe.Community#851): 'public', 'unlisted',
// 'private', or 'unknown' when there is no such stream or the read failed (./recording-visibility.js). Same guard.
router.get('/streams/:id/recording-visibility', async (req, res) => {
    const out = await require('./recording-visibility').forStream(req.params.id);
    res.set('Cache-Control', 'no-store').status(out.reason === 'bad_id' ? 400 : 200).json(out);
});

module.exports = router;
