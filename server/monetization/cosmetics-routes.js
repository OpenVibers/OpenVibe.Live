/**
 * OpenVibe.Live — Cosmetics API Routes
 * 
 * GET    /api/cosmetics/catalog         - All available cosmetics
 * GET    /api/cosmetics/inventory       - User's unlocked cosmetics + equipped
 * GET    /api/cosmetics/equipped/:userId - Public: get equipped cosmetics for a user
 * POST   /api/cosmetics/equip           - Equip a cosmetic
 * POST   /api/cosmetics/unequip         - Unequip a slot
 * PUT    /api/cosmetics/voice           - The chat's "Your voice": { voice: alias | null } (null: one picked for your name)
 */
const express = require('express');
const { requireAuth } = require('../auth/auth');
const { isAdmin } = require('../auth/permissions');
const cosmetics = require('./cosmetics');
const chatDelivery = require('../chat/chat-delivery');

const router = express.Router();

/** Rollout gate: off until Chat scopes decor updates to eligible viewers and strips non-display fields. */
function decorAnnounceEnabled() {
    if (String(process.env.LIVE_DECOR_ANNOUNCE || '') !== '1') return false;
    try { return !require('../drill').enabled; } catch { return true; }
}

// One sequence per person: an equip/unequip announcement whose profile read finishes after a newer
// operation (or after Inventory became unreadable) must not overwrite the newer verified state.
let decorSeq = 0;
const decorLatest = new Map();
// The send still in progress per person (Chat's client retries a failed one for seconds): the next waits for it,
// so an older look retried late cannot arrive at Chat after the newer one.
const decorSending = new Map();

/** Tell Chat right away when someone equips/unequips: its decor cache and every open chat redraw. */
async function announceDecor(userId) {
    if (!decorAnnounceEnabled()) return;
    const id = Number(userId);
    if (!id) return;
    const seq = ++decorSeq;
    decorLatest.set(id, seq);
    if (decorLatest.size > 5000) decorLatest.delete(decorLatest.keys().next().value);
    try {
        const profile = await cosmetics.getCosmeticProfile(id, { strict: true });
        if (profile == null || decorLatest.get(id) !== seq) return;
        const before = decorSending.get(id);
        const send = (async () => {
            if (before) await before;
            // A newer operation started while this one waited: its own announcement carries the latest look.
            if (decorLatest.get(id) !== seq) return;
            await chatDelivery.invalidate({ user: id, decor: profile });
        })();
        const tail = send.catch(() => {});
        decorSending.set(id, tail);
        try { await send; } finally { if (decorSending.get(id) === tail) decorSending.delete(id); }
    } catch (err) {
        console.warn(`[Cosmetics] decor announce failed: ${err.message}`);
    }
}

// ── Get Full Catalog ─────────────────────────────────────────
router.get('/catalog', async (req, res) => {
    // `earn: 'quest'` marks the items a quest on OpenVibe.Quest gives (Inventory's grantors for them).
    const earn = await cosmetics.earnable();
    const catalog = {};
    for (const [id, c] of Object.entries(cosmetics.COSMETICS)) {
        if (c.exclusive) continue;   // one of a kind: only its holder sees it, in their own inventory
        if (!catalog[c.category]) catalog[c.category] = [];
        catalog[c.category].push({ itemId: id, ...c, ...(earn[id] ? { earn: earn[id] } : {}) });
    }
    // Sort each category by tier
    for (const arr of Object.values(catalog)) arr.sort((a, b) => a.tier - b.tier);
    res.json({ catalog });
});

// ── Get User Inventory + Equipped ────────────────────────────
router.get('/inventory', requireAuth, async (req, res) => {
    const data = await cosmetics.getFullInventory(req.user.id);
    res.json(data);
});

// ── Get Equipped Cosmetics (public, for chat rendering) ──────
router.get('/equipped/:userId', async (req, res) => {
    const userId = parseInt(req.params.userId);
    if (!userId) return res.status(400).json({ error: 'Invalid userId' });
    const profile = await cosmetics.getCosmeticProfile(userId);
    res.json(profile);
});

// ── Equip a Cosmetic ─────────────────────────────────────────
router.post('/equip', requireAuth, async (req, res) => {
    const { itemId } = req.body;
    if (!itemId) return res.status(400).json({ error: 'itemId required' });
    const result = await cosmetics.equipCosmetic(req.user.id, itemId, { isAdmin: isAdmin(req.user) });
    if (result.error) return res.status(400).json(result);
    announceDecor(req.user.id);
    res.json(result);
});

// ── Unequip a Slot ───────────────────────────────────────────
router.post('/unequip', requireAuth, async (req, res) => {
    const { slot } = req.body;
    if (!slot) return res.status(400).json({ error: 'slot required (name_effect, particle, hat, voice)' });
    const result = await cosmetics.unequipSlot(req.user.id, slot);
    if (result.error) return res.status(400).json(result);
    announceDecor(req.user.id);
    res.json(result);
});

// ── Your voice (chat settings) ───────────────────────────────
// 404 while Inventory cannot equip by alias yet: the row links to the inventory instead.
router.put('/voice', requireAuth, async (req, res) => {
    const voice = req.body ? req.body.voice : undefined;
    if (voice !== null && (typeof voice !== 'string' || !/^[a-z0-9_]{1,64}$/.test(voice))) return res.status(400).json({ error: 'voice: a voice id, or null' });
    const result = await cosmetics.chooseVoice(req.user.id, voice);
    if (result.notReady) return res.status(404).json({ error: 'Voices cannot be picked here yet', inventory: 'https://openvibe.my/inventory' });
    if (result.error) return res.status(400).json(result);
    announceDecor(req.user.id);
    res.json(result);
});

module.exports = router;
