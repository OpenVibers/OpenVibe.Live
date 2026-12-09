'use strict';
// The admin's Bans list names each ban (UI note #308, Codex 12-09: 15 of 28 production rows read "user null" and
// "Allow access again" could not say whose). GET /api/admin/bans answers, per ban, its kind (account, address, guest,
// deleted), the account's name, the channel for a channel's own ban, and for an address only its last part: never the
// address itself nor a guest's id.
//   node test/admin-bans-list.test.js
const assert = require('assert');
const { banRow } = require('../server/admin/ban-rows');

const account = banRow({ id: 1, user_id: 7, banned_username: 'spammer', ip_address: '203.0.113.45', reason: 'spam', banned_by_username: 'alex', created_at: '2026-12-01' });
assert.deepStrictEqual([account.kind, account.scope, account.username, account.address_hint], ['account', 'site', 'spammer', null], 'an account ban names the account');

const address = banRow({ id: 2, user_id: null, ip_address: '203.0.113.45', reason: 'raid' });
assert.deepStrictEqual([address.kind, address.username, address.address_hint], ['address', null, '…113.45'], 'an address ban says so, with only its last part');

const v6 = banRow({ id: 3, user_id: null, ip_address: '2001:db8:85a3::8a2e:370:7334' });
assert.strictEqual(v6.address_hint, '…:370:7334');

const guest = banRow({ id: 4, user_id: null, anon_id: 'anon-1234', stream_id: 9, stream_title: 'Robot night', channel_username: 'alex' });
assert.deepStrictEqual([guest.kind, guest.scope, guest.channel_username, guest.stream_title], ['guest', 'channel', 'alex', 'Robot night'], 'a channel\'s guest ban names the channel');

const gone = banRow({ id: 5, user_id: null });
assert.strictEqual(gone.kind, 'deleted', 'a ban whose account was deleted says so');

for (const row of [account, address, v6, guest, gone]) {
    const text = JSON.stringify(row);
    assert.ok(!text.includes('203.0.113.45') && !text.includes('2001:db8') && !text.includes('anon-1234'), 'no address or guest id leaves Live');
    assert.ok(Object.prototype.hasOwnProperty.call(row, 'id'), 'the ban id, to lift it by');
}
console.log('admin-bans-list: each ban named by kind, account or channel; no address or guest id in the answer');
