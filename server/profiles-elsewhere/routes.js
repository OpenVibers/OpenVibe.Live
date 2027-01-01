/**
 * Your page on other sites, for the slot's owner (server/profiles-elsewhere), mounted under /api/streams:
 *
 *   GET  /managed/:id/elsewhere/:site            → { site, fields, page: { name, description, category, panels }, page_ref,
 *        versions, missing: [{ field, scope }], no_api, relink_url? }: relink_url asks for every missing scope at once
 *        (only the fields that site has: fields() names them); page_ref names the page shown (a YouTube broadcast)
 *   PUT  /managed/:id/elsewhere/:site            { name?, description?, category?, panels?, page_ref } → { changed, page }
 *        page_ref from the GET: a page that is not there any more (the broadcast ended) is 409 code page-moved, and
 *        YouTube needs it; take-back takes it too
 *        panels: [{ label, from?, buttons: [{ label, command, price, style: { bg, text }, from?, keycode?, alt_keycodes? }] }]:
 *        `from` names the row (its index) or button ([row, button]) it came from in the GET, whose other fields (sound,
 *        keycode …) it keeps; a new button (no `from`) takes its keycode and alt_keycodes from what is sent
 *   POST /managed/:id/elsewhere/:site/take-back  { field, page_ref } → { changed, page }
 *   POST /managed/:id/elsewhere/:site/check      { field, value } → { problems }: the site's rules as you type (no call there)
 *   GET  /managed/:id/elsewhere/robotstreamer/presses → { on, cooldown, commands: { <command>: { label, does, sound?, say?, stage? } } }
 *   PUT  /managed/:id/elsewhere/robotstreamer/presses   the same → the same, or { error, problems } (400): what a press does
 *   PUT  /managed/:id/elsewhere/robotstreamer/panels-and-presses { panels, page_ref, presses } → { changed, page, presses }
 *   POST /managed/:id/elsewhere/robotstreamer/presses/check   the same → { problems: [words] }: its rules, nothing saved
 *
 * :site is robotstreamer, twitch, youtube or kick. A refusal answers { error, problems | refused, retry_after } with
 * 400 (our check), 403 (not your slot; or needs_scope and relink_url: the link lacks that field's permission), 409,
 * 422 (the site refused it), 429 (one save a minute) or 502. With LIVE_PAGES_ELSEWHERE off (the default) they answer
 * 404 as if they did not exist; the title mirrors (RobotStreamer, and keep_title on a destination) work either way.
 */
'use strict';

const express = require('express');
const { requireAuth } = require('../auth/auth');
const pages = require('./index');

const router = express.Router();
const on = (req, res, next) => (process.env.LIVE_PAGES_ELSEWHERE === '1' ? next() : res.status(404).json({ error: 'Not found' }));

// A link again that asks for these scopes too (server/streaming/restream-routes.js keeps the ones already given).
const relink = (req, scopes) => `/api/restream/oauth/${req.params.site}/start?managed_stream_id=${encodeURIComponent(req.params.id)}&scope=${encodeURIComponent(scopes.join(' '))}`;

function answer(req, res, work) {
    res.set('Cache-Control', 'no-store');
    work.then((out) => res.json(out), (err) => {
        const status = Number.isInteger(err?.status) && err.status >= 400 && err.status < 600 ? err.status : 500;
        if (status === 500) console.warn('[PagesElsewhere]', err?.message);
        res.status(status).json({
            error: status === 500 ? 'Could not reach that site.' : err.message,
            ...(err.problems ? { problems: err.problems } : {}),
            ...(err.refused ? { refused: err.refused } : {}),
            ...(err.retryAfter ? { retry_after: err.retryAfter } : {}),
            ...(err.code === 'page-moved' ? { code: err.code } : {}),
            // A field that needs one more permission: the link again that asks for it (server/streaming/restream-routes.js).
            ...(err.needsScope ? { needs_scope: err.needsScope, relink_url: relink(req, [err.needsScope]) } : {}),
        });
    });
}

const who = (req) => ({ site: req.params.site, userId: req.user.id, slotId: req.params.id });
const pageRefOf = (req) => (typeof req.body?.page_ref === 'string' && req.body.page_ref ? req.body.page_ref.slice(0, 300) : undefined);

// What a press on a RobotStreamer button does on the stream (server/integrations/rs-presses.js).
const presses = require('../integrations/rs-presses');
router.get('/managed/:id/elsewhere/robotstreamer/presses', on, requireAuth, (req, res) => answer(req, res, presses.read(req.user.id, req.params.id)));
router.put('/managed/:id/elsewhere/robotstreamer/presses', on, requireAuth, (req, res) => answer(req, res, presses.save(req.user.id, req.params.id, req.body)));
router.put('/managed/:id/elsewhere/robotstreamer/panels-and-presses', on, requireAuth, (req, res) => {
    const { panels, presses: choice } = req.body || {};
    if (!Array.isArray(panels) || !choice || typeof choice !== 'object' || Array.isArray(choice)
        || !choice.commands || typeof choice.commands !== 'object' || Array.isArray(choice.commands)) {
        return res.status(400).json({ error: 'Send the button rows and what each press does.' });
    }
    answer(req, res, pages.save({ site: 'robotstreamer', userId: req.user.id, slotId: req.params.id,
        changes: { panels }, pageRef: pageRefOf(req), presses: choice }));
});
// The same rules, nothing saved: the screen asks before it writes the rows on RobotStreamer, so a choice that would be
// refused never leaves the rows there and the presses here apart.
router.post('/managed/:id/elsewhere/robotstreamer/presses/check', on, requireAuth, (req, res) => answer(req, res, (async () => ({ problems: presses.check(req.body).problems || [] }))()));

router.get('/managed/:id/elsewhere/:site', on, requireAuth, (req, res) => answer(req, res, pages.read(who(req)).then((out) => (out.missing.length
    ? { ...out, relink_url: relink(req, [...new Set(out.missing.map((m) => m.scope))]) } : out))));

router.put('/managed/:id/elsewhere/:site', on, requireAuth, (req, res) => {
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    const changes = {};
    for (const k of ['name', 'description', 'category', 'panels']) if (Object.hasOwn(body, k)) changes[k] = body[k];
    if (!Object.keys(changes).length) return res.status(400).json({ error: 'Send name, description, category or panels.' });
    answer(req, res, pages.save({ ...who(req), changes, pageRef: pageRefOf(req) }));
});

router.post('/managed/:id/elsewhere/:site/take-back', on, requireAuth, (req, res) => {
    answer(req, res, pages.takeBack({ ...who(req), field: String(req.body?.field || ''), pageRef: pageRefOf(req) }));
});

router.post('/managed/:id/elsewhere/:site/check', on, requireAuth, (req, res) => {
    answer(req, res, (async () => pages.check({ site: req.params.site, field: String(req.body?.field || ''), value: req.body?.value }))());
});

module.exports = router;
