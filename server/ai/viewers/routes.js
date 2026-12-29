/**
 * AI Chat Viewers 2.0 — dashboard API.  Mounted at /api/ai-viewers.
 *
 *   GET    /config                 my channel_ai_config + budget + usage
 *   PUT    /config                 save settings (byo_key preserved when blank)
 *   GET    /roster                 my persistent bot roster
 *   PATCH  /bots/:id               edit a bot (name / identity / active)
 *   POST   /bots/:id/clear-memory  wipe a bot's rolling memory
 *   DELETE /bots/:id               delete a bot
 *   POST   /clone                  clone a real chatter into a bot
 *   POST   /preview                generate one sample line (no posting)
 */
'use strict';
const express = require('express');
const db = require('../../db/database');
const chatReads = require('../../chat/chat-reads');
const { requireAuth } = require('../../auth/auth');
const { isStaff, isOwner, requireOwner } = require('../../auth/permissions');
const cloneAudit = require('./clone-audit');
const config = require('../../config');
const budget = require('./budget');
const roster = require('./roster');
const { clearBrain } = require('./fold');
const engine = require('./index');
const settingsMod = require('./settings');
const localOnly = require('./local-only');
const ai = require('../ai-analysis');

const router = express.Router();
const KEY_SENTINEL = '••••••••••••••••';

function sanitizeConfig(cfg) {
    const key = String(cfg.byo_key || '');
    return {
        enabled: !!cfg.enabled,
        num_ambient_bots: cfg.num_ambient_bots ?? 3,
        pacing_seconds: cfg.pacing_seconds ?? 45,
        persona: cfg.persona || '',
        transcribe_enabled: !!cfg.transcribe_enabled,
        vision_enabled: !!cfg.vision_enabled,
        use_shared_key: cfg.use_shared_key === undefined ? true : !!cfg.use_shared_key,
        // A stored null is "no budget" (budget.js reads it as $0), so it is sent as null, never as the 20¢ a new channel
        // starts with: the dashboard showed 0.20 and saved it back on an unrelated save, turning the viewers on.
        daily_budget_cents: cfg.daily_budget_cents === undefined ? 20 : cfg.daily_budget_cents,
        byo_base_url: cfg.byo_base_url || '',
        byo_model: cfg.byo_model || 'gpt-4o-mini',
        has_byo_key: !!key || !!cfg.byo_in_ai,
        byo_key_masked: key || cfg.byo_in_ai ? KEY_SENTINEL : '',
        byo_key_in_ai: !!cfg.byo_in_ai,
    };
}

async function budgetSummary(userId) {
    const st = await budget.budgetStatus(userId);
    return {
        active: st.active,
        reason: st.reason,
        use_shared_key: st.useShared,
        spent_today_usd: Math.round(st.spentToday * 10000) / 10000,
        cap_usd: st.capUsd,
    };
}

function botSummary(b) {
    let persona = {}; let brainObj = {};
    try { persona = JSON.parse(b.persona_json || '{}'); } catch { /* */ }
    try { brainObj = JSON.parse(b.brain_json || '{}'); } catch { /* */ }
    return {
        id: b.id,
        username: b.username,
        display_name: b.display_name || b.username,
        color: persona.color || b.avatar_color || '#8a8aff',
        source: b.source || 'ambient',
        character: (persona.character && persona.character.label) || '',
        blurb: (persona.character && persona.character.blurb) || '',
        identity: persona.identity || brainObj.identity || '',
        memory: brainObj.memory || '',
        is_active: !!b.is_active,
        msg_count: b.msg_count || 0,
        last_active_at: b.last_active_at || null,
        cloned_from: b.cloned_from_ref || null,
    };
}

// ── Config ────────────────────────────────────────────────────
async function statusSafe(userId) { try { return await engine.status(userId); } catch (e) { return { error: e.message }; } }

router.get('/config', requireAuth, async (req, res) => {
    try {
        const cfg = await db.getChannelAiConfig(req.user.id);
        const settings = await settingsMod.getSettings(req.user.id, cfg);
        res.json({
            config: sanitizeConfig(cfg),
            settings,
            local_ai: localOnly.describe(cfg, settings),
            schema: await settingsMod.describe(),
            budget: await budgetSummary(req.user.id),
            status: await statusSafe(req.user.id),
            engine: engine.version,
        });
    } catch (e) {
        res.status(500).json({ error: 'Failed to load AI viewer config' });
    }
});

// ── v3 control surface ────────────────────────────────────────
router.get('/status', requireAuth, async (req, res) => {
    try {
        const st = await statusSafe(req.user.id);
        let stats = null; try { stats = await db.getAiViewerLogStats(req.user.id, 60); } catch { /* */ }
        res.json({ status: st, last_hour: stats, budget: await budgetSummary(req.user.id) });
    } catch (e) { res.status(500).json({ error: 'Failed to load status' }); }
});
router.get('/log', requireAuth, async (req, res) => {
    try {
        const rows = await db.getAiViewerLog(req.user.id, { afterId: parseInt(req.query.after, 10) || 0, limit: parseInt(req.query.limit, 10) || 50, streamId: parseInt(req.query.stream_id, 10) || null });
        res.json({ rows });
    } catch (e) { res.status(500).json({ error: 'Failed to load log' }); }
});
router.get('/threads', requireAuth, async (req, res) => {
    try { res.json({ open: await db.getOpenAiViewerThreads(req.user.id, 10), recent: await db.getRecentClosedAiViewerThreads(req.user.id, 10) }); }
    catch (e) { res.status(500).json({ error: 'Failed to load threads' }); }
});
for (const cmd of ['pause', 'resume', 'nudge']) {
    router.post(`/${cmd}`, requireAuth, async (req, res) => {
        try { res.json({ ok: true, message: await engine.onModCommand(req.user.id, null, [cmd], { by: req.user.username }), status: await statusSafe(req.user.id) }); }
        catch (e) { res.status(500).json({ error: e.message }); }
    });
}
// Mute and Unmute answer once the change is saved, with the engine's words; a save that fails answers 500.
for (const cmd of ['mute', 'unmute']) {
    router.post(`/bots/:id/${cmd}`, requireAuth, async (req, res) => {
        try {
            const bot = await ownBotOr404(req, res);
            if (!bot) return;
            res.json({ ok: true, message: await engine.onModCommand(req.user.id, null, [cmd, bot.username], { by: req.user.username }) });
        } catch (e) { res.status(500).json({ error: e.message }); }
    });
}
router.post('/byo/test', requireAuth, async (req, res) => {
    try {
        const cfg = await db.getChannelAiConfig(req.user.id);
        const body = req.body || {};
        // A stored key lives in OpenVibe.AI: test it there (a one-word run with credential { subject }).
        const typedKey = body.byo_key && body.byo_key !== KEY_SENTINEL;
        if (cfg.byo_in_ai && !typedKey) {
            const provider = await budget.byoProvider(cfg);
            if (!provider) return res.json({ ok: false, error: 'Link a Network account to use your own key' });
            const started = Date.now();
            const r = await ai.llm.complete({ role: 'chat', user: 'Reply with the single word: ok', maxTokens: 5, temperature: 0, timeoutMs: 15000, kind: 'status_check', ownerUserId: req.user.id, provider });
            return res.json(r && r.text ? { ok: true, model: r.model, latencyMs: Date.now() - started, via: 'openvibe-ai' } : { ok: false, error: 'your provider did not answer through OpenVibe.AI' });
        }
        // A key typed but not saved yet (so not in OpenVibe.AI): llm.testProvider, the one direct provider call left.
        const override = await budget.byoProvider({ ...cfg, byo_in_ai: 0, byo_key: typedKey ? body.byo_key : cfg.byo_key, byo_base_url: body.byo_base_url ?? cfg.byo_base_url, byo_model: body.byo_model ?? cfg.byo_model });
        const r = await ai.llm.testProvider(override);
        res.json(r);
    } catch (e) { res.status(500).json({ ok: false, error: e.message }); }
});

router.put('/config', requireAuth, async (req, res) => {
    try {
        const body = req.body || {};
        const fields = {};
        const passBool = ['enabled', 'transcribe_enabled', 'vision_enabled', 'use_shared_key'];
        for (const k of passBool) if (body[k] !== undefined) fields[k] = body[k] ? 1 : 0;
        if (body.num_ambient_bots !== undefined) fields.num_ambient_bots = body.num_ambient_bots;
        if (body.pacing_seconds !== undefined) fields.pacing_seconds = body.pacing_seconds;
        if (body.persona !== undefined) fields.persona = body.persona;
        if (body.daily_budget_cents !== undefined) fields.daily_budget_cents = body.daily_budget_cents;
        if (body.byo_base_url !== undefined) fields.byo_base_url = body.byo_base_url;
        if (body.byo_model !== undefined) fields.byo_model = body.byo_model;
        // The key goes to OpenVibe.AI, never into Live's database (WS-O task 2, byo-credentials.js). A real new key
        // (not blank, not the mask) is sent with the address and models; a change of model alone keeps AI's stored key;
        // byo_key: null removes it.
        const byoSettings = body.settings && body.settings.byo && typeof body.settings.byo === 'object' ? body.settings.byo : null;
        const refused = await require('../byo-credentials').applyConfig(req.user.id, await db.getChannelAiConfig(req.user.id), body.byo_key === KEY_SENTINEL ? undefined : body.byo_key, fields, byoSettings);
        if (refused) return res.status(refused.status).json({ error: refused.error, code: refused.code });
        await db.upsertChannelAiConfig(req.user.id, fields);
        // The daily budget on the site's AI is also a cap in OpenVibe.AI (viewer-quota.js): kept in step on every save
        // that touches it; a failure leaves Live's own pre-check in charge until the next save or the sync script.
        if (fields.use_shared_key !== undefined || fields.daily_budget_cents !== undefined) {
            const q = await require('../viewer-quota').sync(req.user.id);
            if (!['set', 'removed', 'none'].includes(q)) console.warn(`[AI viewers] budget cap not synced to OpenVibe.AI for ${req.user.id}: ${q}`);
        }
        // v3 settings blob (partial merge, validated + clamped in settings.js). The write marks the shared
        // settings revision from start to completion so refreshes and pending commands fence on it.
        if (body.settings && typeof body.settings === 'object') {
            engine.beginSettingsWrite(req.user.id);
            try {
                await settingsMod.updateSettings(req.user.id, body.settings);
            } finally {
                engine.endSettingsWrite(req.user.id);
            }
        }
        try { engine.applyConfigForUser(req.user.id); } catch { /* */ }
        const cfg = await db.getChannelAiConfig(req.user.id);
        const settings = await settingsMod.getSettings(req.user.id, cfg);
        res.json({
            config: sanitizeConfig(cfg),
            settings,
            local_ai: localOnly.describe(cfg, settings),
            budget: await budgetSummary(req.user.id),
            status: await statusSafe(req.user.id),
        });
    } catch (e) {
        res.status(500).json({ error: 'Failed to save AI viewer config' });
    }
});

// ── Roster ────────────────────────────────────────────────────
router.get('/roster', requireAuth, async (req, res) => {
    try {
        const bots = (await db.getChannelAiBots(req.user.id)).map(botSummary);
        res.json({ bots });
    } catch (e) {
        res.status(500).json({ error: 'Failed to load roster' });
    }
});

async function ownBotOr404(req, res) {
    const bot = await db.getChannelAiBot(parseInt(req.params.id, 10));
    if (!bot || bot.channel_user_id !== req.user.id) {
        res.status(404).json({ error: 'Bot not found' });
        return null;
    }
    return bot;
}

router.patch('/bots/:id', requireAuth, async (req, res) => {
    try {
        const bot = await ownBotOr404(req, res);
        if (!bot) return;
        const body = req.body || {};
        const fields = {};
        if (body.display_name !== undefined) fields.display_name = String(body.display_name || '').slice(0, 40) || bot.username;
        if (body.is_active !== undefined) fields.is_active = body.is_active ? 1 : 0;
        let persona = {}; try { persona = JSON.parse(bot.persona_json || '{}') || {}; } catch { /* */ }
        let touched = false;
        if (body.identity !== undefined) { persona.identity = String(body.identity || '').slice(0, 1200); touched = true; }
        if (body.blurb !== undefined) { persona.character = { ...(persona.character || {}), blurb: String(body.blurb || '').slice(0, 300) }; touched = true; }
        if (body.style !== undefined) { persona.style = { ...(persona.style || {}), rules: String(body.style || '').slice(0, 300) }; touched = true; }
        if (body.tts !== undefined) { persona.tts = !!body.tts; touched = true; }
        if (body.color !== undefined && /^#[0-9a-f]{3,8}$/i.test(String(body.color))) { persona.color = String(body.color); fields.avatar_color = persona.color; touched = true; }
        if (touched) fields.persona_json = persona;
        if (Object.keys(fields).length) await db.updateChannelAiBot(bot.id, fields);
        try { engine.applyConfigForUser(req.user.id); } catch { /* */ }
        res.json({ bot: botSummary(await db.getChannelAiBot(bot.id)) });
    } catch (e) {
        res.status(500).json({ error: 'Failed to update bot' });
    }
});

router.post('/bots/:id/clear-memory', requireAuth, async (req, res) => {
    try {
        const bot = await ownBotOr404(req, res);
        if (!bot) return;
        await clearBrain(bot.id);
        res.json({ ok: true, bot: botSummary(await db.getChannelAiBot(bot.id)) });
    } catch (e) {
        res.status(500).json({ error: 'Failed to clear memory' });
    }
});

router.delete('/bots/:id', requireAuth, async (req, res) => {
    try {
        const bot = await ownBotOr404(req, res);
        if (!bot) return;
        await db.deleteChannelAiBot(bot.id);
        try { engine.applyConfigForUser(req.user.id); } catch { /* */ }
        res.json({ ok: true });
    } catch (e) {
        res.status(500).json({ error: 'Failed to delete bot' });
    }
});

// ── Clone a real chatter ──────────────────────────────────────
router.get('/clone-audit', requireAuth, requireOwner, async (req, res) => {
    res.set('Cache-Control', 'private, no-store');
    const before = req.query.before === undefined ? null : Number(req.query.before);
    if (before !== null && (!Number.isSafeInteger(before) || before < 1)) return res.status(400).json({ error: 'Invalid audit cursor' });
    const limit = Math.max(1, Math.min(100, Number.parseInt(String(req.query.limit || ''), 10) || 50));
    try { res.json({ items: await cloneAudit.list({ before, limit }) }); }
    catch { res.status(503).json({ error: 'Staff clone audit unavailable' }); }
});

// A browser account surface, not an app/API-token capability. Network JWT session auth is unchanged.
function noticeBrowser(req, res, next) {
    res.set('Cache-Control', 'private, no-store');
    res.vary('Cookie');
    res.vary('X-OV-Expected-Account');
    const origin = req.get('Origin');
    const localOrigin = new URL(config.baseUrl).origin;
    const site = req.get('Sec-Fetch-Site');
    if (req.get('Authorization') || (site && site !== 'same-origin') ||
        (origin && origin !== localOrigin) || (req.method === 'POST' && origin !== localOrigin)) {
        return res.status(403).json({ error: 'Open this from your Live account' });
    }
    next();
}

function noticeAccount(req, res, next) {
    // The extra header matches the app's visible signed-in account; it grants nothing.
    if (req.authSource !== 'network' || String(req.user.id) !== req.get('X-OV-Expected-Account')) {
        return res.status(403).json({ error: 'Open this from your Live account' });
    }
    next();
}

router.get('/clone-notice', noticeBrowser, requireAuth, noticeAccount, async (req, res) => {
    try { res.json({ notice: await cloneAudit.notice(req.user) }); }
    catch { res.status(503).json({ error: 'Private notice unavailable' }); }
});

router.post('/clone-notice/dismiss', noticeBrowser, requireAuth, noticeAccount, async (req, res) => {
    try {
        await cloneAudit.dismiss(req.user, typeof req.body?.id === 'string' ? req.body.id : '');
        res.sendStatus(204);
    } catch { res.status(503).json({ error: 'Could not dismiss the notice' }); }
});

router.post('/clone', requireAuth, async (req, res) => {
    try {
        const { kind, ref } = req.body || {};
        let src, audit = null;
        if (kind === 'user') {
            const userId = /^([1-9][0-9]*)$/.test(String(ref || '')) ? Number(ref) : null;
            const u = Number.isSafeInteger(userId) ? await db.getUserById(userId) : null;
            if (!u) return res.status(404).json({ error: 'User not found' });
            // Staff may clone anyone; a streamer only from what that person said in their own
            // channel (the site-wide history and the chatter's chat-AI insight, which OpenVibe.Chat
            // keeps, describe other channels too).
            const self = String(u.id) === String(req.user.id);
            if (!self && isStaff(req.user)) {
                audit = { actor: { id: req.user.id, role: req.user.role, isOwner: isOwner(req.user) }, targetKind: 'user', targetId: u.id };
            }
            const wide = self || audit !== null;
            src = {
                kind: 'user', ref: String(userId),
                displayName: u.display_name || u.username,
                insight: wide ? await require('../../chat/insight-client').getUser(userId) : null,
                samples: wide ? ((await chatReads.userHistory(userId, { limit: 30 }))?.messages || [])
                    : (await chatReads.channelSamples(req.user.id, { userId, limit: 30 })) || [],
            };
        } else if (kind === 'relay') {
            // ref = "platform:username"
            const relayRef = String(ref || '');
            const idx = relayRef.indexOf(':');
            const platform = idx > 0 ? relayRef.slice(0, idx) : '';
            const username = idx > 0 ? relayRef.slice(idx + 1) : '';
            if (!platform || !username) return res.status(400).json({ error: 'Bad relay ref' });
            // Keep the preexisting staff relay scope. A relay handle is a history lookup,
            // not a verified recipient: the corresponding audit explicitly stays unresolved.
            const wide = isStaff(req.user);
            if (wide) audit = { actor: { id: req.user.id, role: req.user.role, isOwner: isOwner(req.user) }, targetKind: 'relay' };
            src = {
                kind: 'relay', ref: `${platform}:${username}`,
                displayName: username,
                insight: wide ? await require('../../chat/insight-client').getRelay(platform, username) : null,
                samples: wide ? ((await chatReads.relayHistory(platform, username, { limit: 30 }))?.messages || [])
                    : (await chatReads.channelSamples(req.user.id, { relay: { platform, rawUsername: username }, limit: 30 })) || [],
            };
        } else {
            return res.status(400).json({ error: 'kind must be user or relay' });
        }
        if (!src.samples.length && !src.insight) {
            return res.status(404).json({ error: 'That chatter has not talked in your channel yet' });
        }
        const bot = await roster.createCloneBot(req.user.id, src,
            audit ? (fields) => cloneAudit.commitClone(fields, audit) : undefined);
        try { engine.applyConfigForUser(req.user.id); } catch { /* */ }
        res.status(201).json({ bot: botSummary(bot) });
    } catch {
        console.warn('[AI-Viewers] clone failed');
        res.status(500).json({ error: 'Failed to clone chatter' });
    }
});

// ── Preview one line (no posting) ─────────────────────────────
router.post('/preview', requireAuth, async (req, res) => {
    try {
        const out = await engine.preview(req.user.id);
        if (out && out.error) return res.status(400).json({ error: out.error });
        res.json(out);
    } catch (e) {
        res.status(500).json({ error: 'Preview failed' });
    }
});

module.exports = router;
