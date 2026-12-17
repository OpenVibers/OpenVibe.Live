# Network usernames in Live

Live is a **projection**, not a second username registry. Its numeric user IDs stay
on channels, streams, follows, payments, keys and moderation rows. A verified
Network provider ID (`linked_accounts.service_user_id`) and `subject_id` bind a
Network person to that account. Neither login nor owner bootstrap may claim a
same-named account. Legacy collisions require manual identity verification.

## Release gates (no automatic production migration)

1. Before enabling registration/renames elsewhere, audit Live. Run read-only
   counts first, then review individual matches with authorized operators only:

   ```sql
   SELECT count(*) FROM (SELECT lower(username) FROM users GROUP BY 1 HAVING count(*) > 1) x;
   SELECT count(*) FROM users WHERE username !~ '^[A-Za-z0-9_]{3,24}$'
      OR (display_name IS NOT NULL AND (lower(display_name) <> lower(username)
          OR display_name !~ '^[A-Za-z0-9_]{3,24}$'));
   SELECT count(*) FROM linked_accounts WHERE service = 'network' AND subject_id IS NULL;
   SELECT count(*) FROM (SELECT subject_id FROM linked_accounts WHERE service = 'network'
       AND subject_id IS NOT NULL GROUP BY 1 HAVING count(*) > 1) x;
   SELECT count(*) FROM (SELECT user_id FROM linked_accounts WHERE service = 'network'
       GROUP BY 1 HAVING count(*) > 1) x;
   SELECT count(*) FROM users u WHERE NOT EXISTS
       (SELECT 1 FROM linked_accounts l WHERE l.service = 'network' AND l.user_id = u.id);
   ```

   Do not infer ownership from names, avatars, email, old keys or history. Resolve
   missing subjects with the existing verified provider-ID backfill only. Quarantine
   conflicting records. Review local staff grants and any legacy seeded owners.
   On a fresh install, sign in with Network first; set `OWNER_SUBJECT_ID` once to
   that confirmed subject for the next restart, verify, then remove the setting.
   `ADMIN_USERNAME` and `OWNER_USERNAME` are no longer authority.
2. Validate the immutable links before enabling any reassignment. Require
   one-to-one uniqueness in the production DB after operator approval. Run each
   outside a transaction, inspect invalid indexes if interrupted and retry safely:

   ```sql
   CREATE UNIQUE INDEX CONCURRENTLY live_network_subject_once
       ON linked_accounts(subject_id) WHERE service = 'network' AND subject_id IS NOT NULL;
   CREATE UNIQUE INDEX CONCURRENTLY live_network_user_once
       ON linked_accounts(user_id) WHERE service = 'network';
   CREATE UNIQUE INDEX CONCURRENTLY live_current_username_folded ON users(lower(username));
   ```

   No index or backfill in this runbook is executed by startup. The existing
   lower(username), linked user, subject and service indexes support these reads.
3. Deploy Network's authoritative name lookup, subject batch resolution and
   signed `network.user.updated` events first. Grant Live `identity.subject.resolve`,
   set `OV_OAUTH_CLIENT_SECRET` and verify Events delivery and replay before
   enabling the flag. Replay authoritative **current** snapshots with ascending
   revisions for every linked account, including legacy invalid display names.
   Keep the old display data only in access-controlled backups subject to retention.
   Conflicts roll back the revision and make delivery retryable; investigate
   repeated 503s or unmatched links. A delayed JWT cannot rename a channel.
4. Upgrade the web clients before `LIVE_NETWORK_HANDLES=1`. With this flag,
   the channel page checks Network before SEO lookup; aliases use one no-store
   302, not history or permanent 301s. Suppression and expiry take effect on
   the next lookup. Purge prior edge redirect/HTML caches. Old client-side
   cached 301s cannot be revoked by an origin change. Subscriptions must echo
   the `subject_id` from the channel quote; stale quotes fail closed. Retire old
   verification-key creation. Do not enable public handle recycling on a
   rollback; replay pending events before resuming.

## Clients and validation

- `GET /api/streams/channel/by-subject/:subject_id` is the same public channel
  shape as its username counterpart and never follows a name to someone else.
  `GET /u/:subject_id` resolves one verified account to its current Live page.
  Missing or conflicting links do not yield someone else's profile.
- `channel.subject_id` on the channel and live-only responses and
  `creator_subject_id` / `channel_subject_id` on attributed media are account
  references. Never use historical names to decide edit rights.
- Profile capitalization is edited at https://openvibe.my/profile#username.
  Live does not publish historical aliases or consume a rename allowance.
- Check `npm test -- renamed-channels`, `npm test -- subject-projection`,
  `npm test -- identity-sync`, `npm test -- test-accounts`,
  `npm test -- n-1.test` and the billing/authorization/SEO suites. Test the
  production concurrency and cache behavior in staging before enabling. These
  local PGlite tests are not a live deployment, a load test, or an audit of the
  production links.
