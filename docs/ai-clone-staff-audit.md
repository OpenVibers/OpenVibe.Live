# Staff AI clone audit and private notices

Live records when staff use the existing site-wide chat permission to create an AI viewer based on a different OpenVibe
user. The bot and audit row commit together; if the audit cannot be written, no bot is created. The actor's own channel
is still the clone's destination. Self-clones and channel-only clones do not use the staff audit. A relay handle does
not prove an immutable identity; relayed chatters can still be cloned from the caller's channel, but never from
site-wide relay history by handle alone. None of these paths represents consent from the target.

`GET /api/ai-viewers/clone-audit?before=<bot id>&limit=50` requires the authenticated Live owner. The response is
private and never cached. It lists actor/target Live IDs, known canonical Network subjects, actor role, destination,
created outcome and timestamps. It contains no samples, descriptions, handles, messages, model/provider details, keys,
or prompt output. Deleting a bot does not erase its audit evidence; this PR adds no automated audit retention job.

**Target notice delivery is pending and disabled in this PR.** A singly linked target's canonical subject is retained
with a pending notice intent; an unlinked or ambiguous target is marked unresolved. Live sends no notification, email,
digest, browser push, or other outbound message about these clones. Network's current push API uses `silent` to prevent
browser push only; the stored notification can still reach the immediate email queue or a digest. Selecting a low
priority or another category is not a durable, fail-closed delivery restriction.

Before enabling delivery, Network needs a capability-scoped write that durably opts a notification into the bell only
and excludes it from **both** immediate email and digests as well as browser push. The receiver must provide an
idempotent receipt per clone; Live must recheck the target's immutable identity before any authorized dispatch. No
worker or retry is enabled here, and a pending row must never be reported as delivered.
