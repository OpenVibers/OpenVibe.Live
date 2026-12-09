'use strict';
/**
 * One ban as the admin's Bans list shows it (GET /api/admin/bans; UI note #308, Codex 12-09: 15 of 28 production rows
 * read "user null"): its kind, the account's name, the channel for a channel's own ban, and for a network address only
 * its last part. Never the address itself nor a guest's id.
 */
function addressHint(ip) {
    const s = String(ip || '').trim();
    if (!s) return null;
    if (s.includes(':')) return '…:' + s.split(':').filter(Boolean).slice(-2).join(':');
    const parts = s.split('.');
    return parts.length === 4 ? '…' + parts.slice(-2).join('.') : '…';
}
function banKind(b) {
    if (b.user_id) return 'account';
    if (b.anon_id) return 'guest';
    if (b.ip_address) return 'address';
    return 'deleted';
}
const banRow = (b) => ({
    id: b.id,
    kind: banKind(b),
    scope: b.stream_id ? 'channel' : 'site',
    user_id: b.user_id || null,
    username: b.banned_username || null,
    banned_username: b.banned_username || null,
    address_hint: b.user_id ? null : addressHint(b.ip_address),
    stream_id: b.stream_id || null,
    stream_title: b.stream_title || null,
    channel_username: b.channel_username || null,
    reason: b.reason || null,
    banned_by_username: b.banned_by_username || null,
    expires_at: b.expires_at || null,
    created_at: b.created_at || null,
});

module.exports = { banRow, addressHint, banKind };
