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

For a singly-linked target, Live verifies the current canonical binding again and attempts one bell-only Network
notice using its existing notification grant. It sends no chat contents, staff identity or public mention. An unlinked,
ambiguous, changed or missing recipient is `unresolved`; Live does not guess a destination. Network can honor a
disabled notification category (`skipped`). `not_sent` means there was no accepted send; `unknown` means a reply could
not establish the outcome. An interruption can leave a row `pending` (before the claim) or `attempting` (after it).
There is no automatic retry: the existing Network push interface does not deduplicate this notification type, and
replaying a lost response could send a second notice. The owner audit is the source of truth for these outcomes.
Distinct newly created bots have distinct audit rows and notices.
