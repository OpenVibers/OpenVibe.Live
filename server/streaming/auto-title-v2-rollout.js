'use strict';

function ownerIds(raw = process.env.LIVE_AUTO_TITLE_V2_OWNER_IDS) {
    const text = String(raw ?? '').trim();
    if (!text) return null;
    const ids = text.split(',').map(value => value.trim());
    // A typo in a pilot must never enable v2 for every account.
    if (ids.length > 100 || ids.some(id => !/^[1-9]\d{0,15}$/.test(id) || !Number.isSafeInteger(Number(id)))) return [];
    return [...new Set(ids.map(Number))];
}

function enabled() {
    return process.env.LIVE_AUTO_TITLE !== 'off' && process.env.LIVE_AUTO_TITLE_V2 === '1' && !require('../drill').enabled;
}

function allows(ownerId) {
    if (!/^[1-9]\d{0,15}$/.test(String(ownerId ?? ''))) return false;
    const id = Number(ownerId);
    if (!enabled() || !Number.isSafeInteger(id) || id < 1) return false;
    const ids = ownerIds();
    return ids === null || ids.includes(id);
}

module.exports = { ownerIds, enabled, allows, pilot: () => ownerIds() !== null };
