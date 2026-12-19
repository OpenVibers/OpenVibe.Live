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
3. **Before strict mode:** deploy the
   authenticated `/internal/identity/resolve` with both `subject_id` and
   `legacy_username` (including the `legacy_link: true` reuse decision),
   authoritative name lookup, subject batch resolution and signed
   `network.user.updated` events first. Grant Live `identity.subject.resolve`,
   configure `OV_OAUTH_CLIENT_SECRET` and verify both reads with disposable
   accounts in staging. See the temporary Live-first behavior below.
   Verify Events delivery and replay
   before enabling the flag. Replay authoritative **current** snapshots with ascending
   revisions for every linked account, including legacy invalid display names.
   Keep the old display data only in access-controlled backups subject to retention.
   Conflicts roll back the revision and make delivery retryable; investigate
   repeated 503s or unmatched links. A delayed JWT cannot rename a channel.
4. Upgrade the web clients before `LIVE_NETWORK_HANDLES=1`. This switch gates
   ordinary current-handle actions and stream subpaths and also forces strict
   profile handling. Aliases use one no-store 302, not history or permanent 301s.
   Suppression and expiry take effect on
   the next lookup. Purge prior edge redirect/HTML caches. Old client-side
   cached 301s cannot be revoked by an origin change. Subscriptions must echo
   the `subject_id` from the channel quote; stale quotes fail closed. Retire old
   verification-key creation. Do not enable public handle recycling on a
   rollback; replay pending events before resuming. Once any name is recycled,
   do not roll back to a Live version without this profile guard.

## Temporary Live-first upgrade (before any rename or reuse)

A pasted `/%40name` is the encoded spelling of a single channel profile.
Live checks it through the same existing authority before its temporary
`/@name` redirect. The spelling-only hop keeps the original query, including
any subject pin; alias/case changes keep the normal subject-bound hop.
Encoded nested paths (slots, popouts, agents) are not changed.

Live may roll out first with no new settings while Network renames/reuse have
never been enabled. This is the default when `LIVE_NETWORK_HANDLES` and
`LIVE_LEGACY_PROFILE_STRICT` are both unset or `0`. Any other value for either
switch, or a separately supplied `NETWORK_USERNAME_ENABLED` other than `0`,
forces strict behavior. Live does not receive Network's switch automatically.

Every bare `GET` or `HEAD /@name` still asks Network first. Only an unsupported
selector (400 or a valid current projection without the legacy marker), service
authentication unavailable (including 401/403), transport failures, timeouts,
429 or 5xx (including 502) may use the existing local channel or account page.
This preserves normal SEO, shell and hydration with no redirect or inferred
identity and no caching. Different-owner history can veto but not select a destination.
Missing, deleted, ambiguous, banned or conflicting local records, explicit
negative decisions and malformed guarded responses cannot use this exception.

A Network 404 intentionally does not distinguish an unknown name from a
suppressed or reused one. In this pre-reuse window only, a genuinely Live-only
page can still render on 404. It must have one eligible local owner, no Network
link (including pending subject backfill), no matching Network link elsewhere
or subject projection, and no other historical owner. Do not infer ownership
from the 404 or retry via public name discovery. Neither exception applies to
`/u/`, `ov_subject`, subpaths, actions or writes.

**In the same GO that enables renames/reuse, strict mode goes first.** Verify
the guarded Network resolver and grant. Set `LIVE_LEGACY_PROFILE_STRICT=1` on
**every** Live instance and rollback configuration, restart and verify strict
behavior (staging: no redirect on outage for bare or bound links, 404 for a
reused name). Keep reuse off until the whole fleet is strict. Never unset or
disable strict after first use, even when rolling the other switches back.
Never roll back below this strict-capable Live version after reuse.

## Clients and validation

- `GET /api/streams/channel/by-subject/:subject_id` is the same public channel
  shape as its username counterpart and never follows a name to someone else.
  Live wallet payments, subscription notices and Stripe subscription returns
  use `GET /u/:subject_id`. The existing SPA needs a channel name to boot:
  a no-store 302 carries `ov_subject` to `/@current` and preserves unrelated
  query fields. Both hops resolve the exact subject, not the displayed name,
  and verify the local provider/user mapping. A stale second hop is refused.
  SSR reads that user ID; early loading and hydration use the bound subject.
- An old wallet's `/@name` and a fresh pasted bare `/@name` are indistinguishable.
  Outside the pre-reuse exception both require Network's affirmative decision before SEO or SPA
  lookup. A held alias may redirect to its verified owner's pinned page.
  Reused, expired, suppressed, deleted or unprovable names are neutral (404);
  missing credentials, unsupported responses and outages are unavailable (503).
  Neither response redirects, discloses history or uses cached discovery data.
  A new owner of a recycled name can still use their own `/u/:subject_id`.
  Current-name discovery and unpinned `/@name/slot` links are not wallet links.
- `channel.subject_id` on the channel and live-only responses and
  `creator_subject_id` / `channel_subject_id` on attributed media are account
  references. Never use historical names to decide edit rights.
- Profile capitalization is edited at https://openvibe.my/profile#username.
  Live does not publish historical aliases or consume a rename allowance.
- Check `npm test -- renamed-channels`, `npm test -- seo-ssr`, `npm test -- page-status`,
  `npm test -- network-principal`, `npm test -- subject-projection`,
  `npm test -- identity-sync`, `npm test -- test-accounts`,
  `npm test -- n-1.test` and the billing/authorization/SEO suites. Test the
  production concurrency and cache behavior in staging before enabling. These
  local PGlite tests are not a live deployment, a load test, or an audit of the
  production links.
