/**
 * OpenVibe.Live — Cosmetics API Routes
 * 
 * GET    /api/cosmetics/catalog         - All available cosmetics
 * GET    /api/cosmetics/inventory       - User's unlocked cosmetics + equipped
 * GET    /api/cosmetics/equipped/:userId - Public: get equipped cosmetics for a user
 * POST   /api/cosmetics/equip           - Equip a cosmetic
 * POST   /api/cosmetics/unequip         - Unequip a slot
 */
const express = require('express');
const { requireAuth } = require('../auth/auth');
const { isAdmin } = require('../auth/permissions');
const cosmetics = require('./cosmetics');
const chatDelivery = require('../chat/chat-delivery');

const router = express.Router();

/** Tell Chat right away when someone equips/unequips: its decor cache and every open chat redraw. */
async function announceDecor(userId) {
    try {
        const profile = await cosmetics.getCosmeticProfile(userId);
        await chatDelivery.invalidate({ user: userId, decor: profile });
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

module.exports = router;
